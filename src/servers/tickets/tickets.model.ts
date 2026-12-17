import {
  webhookDeliveries,
  ticketArtifacts,
  ticketsKeySeq,
  pullRequests,
  artifacts,
  stations,
  tickets,
  gates,
  runs,
} from '../../integrations/postgres/postgres.definitions';
import { NewPullRequestRow, PullRequestRow } from '../../integrations/postgres/postgres.types';
import { NewTicketRow, TicketRow, GateRow } from '../../integrations/postgres/postgres.types';
import { getTableColumns, SQLWrapper, sql, SQL, and, asc, eq, lt, ne, or } from 'drizzle-orm';
import { arrayContains, isNotNull, notExists, inArray, isNull, desc } from 'drizzle-orm';
import { TicketArtifactRow } from '../../integrations/postgres/postgres.types';
import { PgUpdateSetSource, LockConfig, PgColumn } from 'drizzle-orm/pg-core';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { ArtifactsModel } from '../artifacts/artifacts.model';
import { toArtifact, isEmpty } from '../../helpers/utils';
import { Database, Runs } from '../../helpers/constants';
import { Artifact } from '../artifacts/artifacts.types';
import { Postgres } from '../../integrations/postgres';
import { Pipeline } from '../pipeline/pipeline.types';
import * as Types from './tickets.types';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';

// NOTE: at most one per ticket: a gate opens only on waiting, and waiting ends at its decision
function openGateOf(ticketId: string | typeof tickets.id): SQL | undefined {
  const where: SQL | undefined = and(eq(gates.ticket_id, ticketId), eq(gates.status, 'open'));

  return where;
}

const { pipeline: _pipeline, ...ownColumns } = getTableColumns(tickets);

// NOTE: a ticket without its pipeline copy, which is tens of KB: only the copy's config and version are read
const ticketColumns = {
  ...ownColumns,
  pipeline_config: sql<string>`${tickets.pipeline}->>'config'`,
  pipeline_version: sql<number>`(${tickets.pipeline}->>'version')::int`,
};

// NOTE: a run's station columns, as an insert or update of the station returns them
const stationColumns = {
  id: stations.id,
  name: stations.name,
  status: stations.status,
  attempt: stations.attempt,
  created: stations.created,
  modified: stations.modified,
};

// NOTE: a run's runs row columns, as an update of the row returns them
const runRowColumns = {
  job_name: runs.job_name,
  model: runs.model,
  input_tokens: runs.input_tokens,
  output_tokens: runs.output_tokens,
  reasoning_tokens: runs.reasoning_tokens,
  cache_read_tokens: runs.cache_read_tokens,
  cache_write_tokens: runs.cache_write_tokens,
  cost_usd: runs.cost_usd,
  started: runs.started,
  finished: runs.finished,
};

// NOTE: `output` is read only where it is needed, so a ticket's runs never load their documents
const runColumns = { ...stationColumns, ...runRowColumns };

// NOTE: a run with no runs row yet: what createRun inserts, and every column it leaves unset
const EMPTY_RUN_ROW: Types.RunRowSaved = {
  job_name: null,
  model: null,
  input_tokens: null,
  output_tokens: null,
  reasoning_tokens: null,
  cache_read_tokens: null,
  cache_write_tokens: null,
  cost_usd: null,
  started: null,
  finished: null,
};

// NOTE: plain SQL, so the subquery keeps its qualified columns; numeric, so money is never a float in SQL
const sumOfTicketRuns: string = `select sum("runs"."cost_usd") from "runs" where "runs"."ticket_id" = "tickets"."id"`;
const ticketCost: SQL<number> = sql<number>`coalesce((${sql.raw(sumOfTicketRuns)}), 0)`.mapWith(
  Number,
);

// NOTE: the top of a board column now, as the SQL default too; midpoints collide after about 20 drops in one gap
export function toTopRank(epochMs: number): number {
  const rank: number = -epochMs;

  return rank;
}

export class TicketsModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: a lock wait over Database.LOCK_TIMEOUT_MS throws and rolls the whole transaction back
  async transaction<T>(work: (model: TicketsModel) => Promise<T>): Promise<T> {
    const result: T = await this.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${Database.LOCK_TIMEOUT_MS}`));

      const output: T = await work(new TicketsModel(tx));

      return output;
    });

    return result;
  }

  // NOTE: on this model's connection, so inside `transaction` it reads and writes in the transaction
  artifacts(): ArtifactsModel {
    const model: ArtifactsModel = new ArtifactsModel(this.db);

    return model;
  }

  // NOTE: the key number comes from the sequence inside the insert, so a failed insert only leaves a gap
  async create(
    input: Types.CreateTicketInput,
    user_id: string,
    pipeline: Pipeline,
  ): Promise<Types.PipelineTicket> {
    const values: NewTicketRow = this.toNewRow(input, user_id, pipeline);

    const [row]: Types.TicketColumns[] = await this.db
      .insert(tickets)
      .values(values)
      .returning(ticketColumns);

    const ticket: Types.PipelineTicket = {
      ...this.toFields({ ticket: row, gate: null }),
      stations: [],
      copy: pipeline,
    };

    return ticket;
  }

  // NOTE: a new ticket is ready at intake, stamped with the pipeline it will run
  private toNewRow(
    input: Types.CreateTicketInput,
    user_id: string,
    pipeline: Pipeline,
  ): NewTicketRow {
    const { risk, type = 'triage', tags = [], ...fields }: Types.CreateTicketInput = input;
    const { repositories = [] }: Types.CreateTicketInput = input;
    const created: number = Date.now();
    const key: SQL = sql`${env.TICKET_KEY_PREFIX} || '-' || nextval(${ticketsKeySeq.seqName})`;
    const values: NewTicketRow = {
      ...fields,
      id: randomUUID(),
      key,
      type,
      status: 'ready',
      risk_level: risk?.level,
      risk_reason: risk?.reason,
      tags,
      repositories,
      pipeline_id: randomUUID(),
      user_id,
      station: 'intake',
      auto_approve: false,
      pipeline,
      rank: toTopRank(created),
      created,
      modified: created,
    };

    return values;
  }

  async getById(ticketId: string): Promise<Types.Ticket | undefined> {
    const [row]: Types.TicketColumns[] = await this.db
      .select(ticketColumns)
      .from(tickets)
      .where(eq(tickets.id, ticketId));

    if (!row) return undefined;

    const runs: Types.Run[] = await this.listRuns(ticketId);
    const ticket: Types.Ticket = await this.withRelations(row, runs);

    return ticket;
  }

  // NOTE: FOR UPDATE, so changes to one ticket run one at a time; skipLocked answers undefined, not waits
  async getByIdForUpdate(
    ticketId: string,
    skipLocked: boolean,
  ): Promise<Types.PipelineTicket | undefined> {
    const lock: LockConfig = skipLocked ? { skipLocked } : {};

    const [locked]: Types.LockedTicketColumns[] = await this.db
      .select({ ...ticketColumns, pipeline: tickets.pipeline })
      .from(tickets)
      .where(eq(tickets.id, ticketId))
      .for('update', lock);

    if (!locked) return undefined;

    const { pipeline: copy, ...row }: Types.LockedTicketColumns = locked;
    const runs: Types.Run[] = await this.listRuns(ticketId);
    // NOTE: not joined: after a lock wait Postgres re-reads the locked row, not the joined one
    const gate: GateRow | null = await this.getOpenGate(ticketId);
    const ticket: Types.PipelineTicket = {
      ...this.toFields({ ticket: row, gate }),
      stations: runs,
      copy,
    };

    return ticket;
  }

  // NOTE: its own query after the update, so the cost counts the run this transaction just ended
  private async getCost(ticketId: string): Promise<number> {
    const [{ cost_usd }]: Types.TicketCost[] = await this.db
      .select({ cost_usd: ticketCost })
      .from(tickets)
      .where(eq(tickets.id, ticketId));

    return cost_usd;
  }

  // NOTE: the copy stamped on the ticket at submit; undefined when the ticket is gone
  async getPipeline(ticketId: string): Promise<Pipeline | undefined> {
    const [row]: Pick<TicketRow, 'pipeline'>[] = await this.db
      .select({ pipeline: tickets.pipeline })
      .from(tickets)
      .where(eq(tickets.id, ticketId));

    const pipeline: Pipeline | undefined = row?.pipeline;

    return pipeline;
  }

  private async getOpenGate(ticketId: string): Promise<GateRow | null> {
    const [row]: GateRow[] = await this.db.select().from(gates).where(openGateOf(ticketId));
    const gate: GateRow | null = row ?? null;

    return gate;
  }

  private async listRuns(ticketId: string): Promise<Types.Run[]> {
    const rows: Types.RunColumns[] = await this.db
      .select(runColumns)
      .from(stations)
      .leftJoin(runs, eq(runs.id, stations.id))
      .where(eq(stations.ticket_id, ticketId))
      .orderBy(stations.created, stations.attempt);

    const listed: Types.Run[] = rows.map((row) => this.toRun(row));

    return listed;
  }

  // NOTE: the ticket's artifacts in the order they were attached; ties are ordered by artifact id
  private async listArtifacts(ticketId: string): Promise<Artifact[]> {
    const on: SQL = eq(artifacts.id, ticketArtifacts.artifact_id);
    const where: SQL = eq(ticketArtifacts.ticket_id, ticketId);

    const rows: Types.JoinedArtifact[] = await this.db
      .select({ artifact: artifacts })
      .from(ticketArtifacts)
      .innerJoin(artifacts, on)
      .where(where)
      .orderBy(ticketArtifacts.created, ticketArtifacts.artifact_id);

    const attached: Artifact[] = rows.map(({ artifact }) => toArtifact(artifact));

    return attached;
  }

  // NOTE: ties are ordered by id, so rows with the same timestamp keep a stable order between pages
  async list(
    filters: Types.TicketFilters,
    { limit, offset, sort, sortBy }: Pagination,
  ): Promise<Types.TicketPage> {
    const column: PgColumn = this.toSortColumn(sortBy);
    const order: typeof asc = this.isAsc(sort) ? asc : desc;
    const where: SQL | undefined = this.toWhere(filters);

    const rows: Types.CountedTicket[] = await this.db
      .select({
        ticket: ticketColumns,
        gate: gates,
        cost_usd: ticketCost,
        total: sql<number>`count(*) over()`.mapWith(Number),
      })
      .from(tickets)
      .leftJoin(gates, openGateOf(tickets.id))
      .where(where)
      .orderBy(order(column), order(tickets.id))
      .limit(limit)
      .offset(offset);

    const ids: string[] = rows.map(({ ticket }) => ticket.id);
    const pulls: PullRequestRow[] = await this.listPullRequestsOf(ids);
    const data: Types.TicketSummary[] = rows.map((row) => this.toSummary(row, pulls));
    // NOTE: the total is read from the first row; a page with no rows needs its own count
    const total: number = rows.length ? rows[0].total : await this.db.$count(tickets, where);

    return { data, total };
  }

  private toSortColumn(sortBy: string): PgColumn {
    if (this.isRank(sortBy)) return tickets.rank;

    if (this.isModified(sortBy)) return tickets.modified;

    return tickets.created;
  }

  private isRank(sortBy: string): boolean {
    const isRank: boolean = sortBy === 'rank';

    return isRank;
  }

  private isModified(sortBy: string): boolean {
    const isModified: boolean = sortBy === 'modified';

    return isModified;
  }

  private isAsc(sort: SortOrder): boolean {
    const isAsc: boolean = sort === 'asc';

    return isAsc;
  }

  private toWhere(filters: Types.TicketFilters): SQL | undefined {
    const { status, station, risk, tag, user_id, project_id }: Types.TicketFilters = filters;
    const conditions: SQL[] = [];

    if (status !== undefined) conditions.push(eq(tickets.status, status));
    if (station !== undefined) conditions.push(eq(tickets.station, station));
    if (risk !== undefined) conditions.push(eq(tickets.risk_level, risk));
    if (tag !== undefined) conditions.push(arrayContains(tickets.tags, [tag]));
    if (user_id !== undefined) conditions.push(eq(tickets.user_id, user_id));
    if (project_id !== undefined) conditions.push(eq(tickets.project_id, project_id));

    const where: SQL | undefined = and(...conditions);

    return where;
  }

  // NOTE: its stations go with it through ON DELETE CASCADE; its runs rows stay with ticket_id null
  async deleteById(ticketId: string): Promise<boolean> {
    const deleted: Pick<TicketRow, 'id'>[] = await this.db
      .delete(tickets)
      .where(eq(tickets.id, ticketId))
      .returning({ id: tickets.id });

    const isDeleted: boolean = !isEmpty(deleted);

    return isDeleted;
  }

  // NOTE: runs are passed in, as the caller already holds them after the move
  async updateState(
    ticketId: string,
    state: Types.TicketState,
    runs: Types.Run[],
    rank: number,
  ): Promise<Types.Ticket> {
    const { status, station }: Types.TicketState = state;

    const [row]: Types.TicketColumns[] = await this.db
      .update(tickets)
      .set({ status, station, rank, modified: Date.now() })
      .where(eq(tickets.id, ticketId))
      .returning(ticketColumns);

    const ticket: Types.Ticket = await this.withRelations(row, runs);

    return ticket;
  }

  // NOTE: leaves modified alone: the same request's update already set it
  async setRank(ticketId: string, rank: number): Promise<Types.Ticket> {
    const [row]: Types.TicketColumns[] = await this.db
      .update(tickets)
      .set({ rank })
      .where(eq(tickets.id, ticketId))
      .returning(ticketColumns);

    const runs: Types.Run[] = await this.listRuns(ticketId);
    const ticket: Types.Ticket = await this.withRelations(row, runs);

    return ticket;
  }

  // NOTE: the output of a report that came after the run ended, so a repeat of it is skipped
  async saveLateOutput(runId: string, output: Record<string, unknown>): Promise<void> {
    const modified: number = Date.now();

    await this.db.update(stations).set({ output, modified }).where(eq(stations.id, runId));
  }

  // NOTE: a field left out is not changed; a risk sent without a reason clears the stored one.
  // A rank alone leaves modified alone, like setRank: the merge sweep keys on it
  async update(ticketId: string, edit: Types.TicketEdit): Promise<Types.Ticket> {
    const { risk, ...fields }: Types.TicketEdit = edit;
    const names: string[] = Object.keys(edit);
    const rankOnly: boolean = names.length === 1 && names[0] === 'rank';

    const [row]: Types.TicketColumns[] = await this.db
      .update(tickets)
      .set({
        ...fields,
        ...(risk && { risk_level: risk.level, risk_reason: risk.reason ?? null }),
        ...(!rankOnly && { modified: Date.now() }),
      })
      .where(eq(tickets.id, ticketId))
      .returning(ticketColumns);

    const runs: Types.Run[] = await this.listRuns(ticketId);
    const ticket: Types.Ticket = await this.withRelations(row, runs);

    return ticket;
  }

  // NOTE: the ticket with what other tables hold for it
  private async withRelations(row: Types.TicketColumns, runs: Types.Run[]): Promise<Types.Ticket> {
    const gate: GateRow | null = await this.getOpenGate(row.id);
    const pulls: PullRequestRow[] = await this.listPullRequests(row.id);
    const attached: Artifact[] = await this.listArtifacts(row.id);
    const cost_usd: number = await this.getCost(row.id);
    const costed: Types.CostedTicket = { ticket: row, gate, cost_usd };
    const ticket: Types.Ticket = this.toTicket(costed, runs, pulls, attached);

    return ticket;
  }

  async hasArtifact(ticketId: string, artifactId: string): Promise<boolean> {
    const where: SQL = this.whereLink(ticketId, artifactId);

    const [link]: Pick<TicketArtifactRow, 'artifact_id'>[] = await this.db
      .select({ artifact_id: ticketArtifacts.artifact_id })
      .from(ticketArtifacts)
      .where(where);

    const attached: boolean = Boolean(link);

    return attached;
  }

  async countArtifacts(ticketId: string): Promise<number> {
    const where: SQL = eq(ticketArtifacts.ticket_id, ticketId);
    const count: number = await this.db.$count(ticketArtifacts, where);

    return count;
  }

  async attachArtifact(ticketId: string, artifactId: string, user_id: string): Promise<void> {
    const created: number = Date.now();

    await this.db
      .insert(ticketArtifacts)
      .values({ ticket_id: ticketId, artifact_id: artifactId, user_id, created });
  }

  // NOTE: deletes only the link, never the artifact
  async detachArtifact(ticketId: string, artifactId: string): Promise<boolean> {
    const where: SQL = this.whereLink(ticketId, artifactId);

    const [link]: Pick<TicketArtifactRow, 'artifact_id'>[] = await this.db
      .delete(ticketArtifacts)
      .where(where)
      .returning({ artifact_id: ticketArtifacts.artifact_id });

    const detached: boolean = Boolean(link);

    return detached;
  }

  // NOTE: never undefined, so a delete of one link can never run without its filter
  private whereLink(ticketId: string, artifactId: string): SQL {
    const conditions: SQL[] = [
      eq(ticketArtifacts.ticket_id, ticketId),
      eq(ticketArtifacts.artifact_id, artifactId),
    ];

    const where: SQL | undefined = and(...conditions);

    if (!where) throw new Error('The WHERE clause of a ticket artifact link is empty');

    return where;
  }

  // NOTE: its runs row from the start, with the ticket's key, so its cost outlives the ticket
  async createRun(
    ticketId: string,
    ticketKey: string,
    name: Types.AgentStation,
    attempt: number,
  ): Promise<Types.Run> {
    const id: string = randomUUID();
    const created: number = Date.now();

    const [row]: Types.StationColumns[] = await this.db
      .insert(stations)
      .values({
        id,
        ticket_id: ticketId,
        name,
        status: 'requested',
        attempt,
        created,
        modified: created,
      })
      .returning(stationColumns);

    await this.db.insert(runs).values({
      id,
      ticket_id: ticketId,
      ticket_key: ticketKey,
      name,
      attempt,
      status: 'requested',
      created,
    });

    const run: Types.Run = this.toRun({ ...row, ...EMPTY_RUN_ROW });

    return run;
  }

  // NOTE: the runs row first, so a missing one (ensureRunRow) is copied from the station before it moves
  async updateRun(runId: string, report: Types.RunReport, modified: number): Promise<Types.Run> {
    const { status, output, reason, job_name, ...data }: Types.RunReport = report;
    const values: PgUpdateSetSource<typeof runs> = {
      ...data,
      status,
      job_name: this.keepFirst(runs.job_name, job_name),
    };

    const saved: Types.RunRowSaved = await this.setRunRow(runId, values);

    const [row]: (Types.StationColumns | undefined)[] = await this.db
      .update(stations)
      .set({ status, output, reason, modified })
      .where(and(eq(stations.id, runId), inArray(stations.status, [...Types.OPEN_RUN_STATUSES])))
      .returning(stationColumns);

    // NOTE: callers move only open runs under the ticket's lock; this throw rolls the runs row back too
    if (!row) throw new Error(`Run '${runId}' is not open`);

    const run: Types.Run = this.toRun({ ...row, ...saved });

    return run;
  }

  // NOTE: the update first; only a run without a runs row costs a second try (ensureRunRow, GM-044)
  private async setRunRow(
    runId: string,
    values: PgUpdateSetSource<typeof runs>,
  ): Promise<Types.RunRowSaved> {
    const updated: Types.RunRowSaved | undefined = await this.updateRunRow(runId, values);

    if (updated) return updated;

    await this.ensureRunRow(runId);

    const saved: Types.RunRowSaved | undefined = await this.updateRunRow(runId, values);

    if (!saved) throw new Error(`Run '${runId}' has no station to take its runs row from`);

    return saved;
  }

  private async updateRunRow(
    runId: string,
    values: PgUpdateSetSource<typeof runs>,
  ): Promise<Types.RunRowSaved | undefined> {
    const [saved]: Types.RunRowSaved[] = await this.db
      .update(runs)
      .set(values)
      .where(eq(runs.id, runId))
      .returning(runRowColumns);

    return saved;
  }

  // NOTE: rollout bridge for runs the previous version created; GM-044 removes it with setRunRow's retry
  private async ensureRunRow(runId: string): Promise<void> {
    const isRunning: SQL | undefined = eq(stations.status, 'running');
    const hasEnded: SQL | undefined = inArray(stations.status, [...Types.ENDED_RUN_STATUSES]);

    // NOTE: plain SQL, as drizzle's insert from a select must name every column of the table
    await this.db.execute(sql`
      insert into "runs" ("id", "ticket_id", "ticket_key", "name", "attempt", "status", "started", "finished", "created")
      select "stations"."id", "stations"."ticket_id", "tickets"."key", "stations"."name",
        "stations"."attempt", "stations"."status",
        case when ${isRunning} then "stations"."modified" end,
        case when ${hasEnded} then "stations"."modified" end,
        "stations"."created"
      from "stations" join "tickets" on "tickets"."id" = "stations"."ticket_id"
      where "stations"."id" = ${runId}
      on conflict ("id") do nothing`);
  }

  // NOTE: an ignored report fills only empty fields and never the times, so its cost's month stays
  async fillRun(runId: string, fields: Types.LateFields): Promise<Types.Run> {
    const { job_name, model, input_tokens, output_tokens }: Types.LateFields = fields;
    const { reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd }: Types.LateFields =
      fields;
    const values: PgUpdateSetSource<typeof runs> = {
      job_name: this.keepFirst(runs.job_name, job_name),
      model: this.keepFirst(runs.model, model),
      input_tokens: this.keepFirst(runs.input_tokens, input_tokens),
      output_tokens: this.keepFirst(runs.output_tokens, output_tokens),
      reasoning_tokens: this.keepFirst(runs.reasoning_tokens, reasoning_tokens),
      cache_read_tokens: this.keepFirst(runs.cache_read_tokens, cache_read_tokens),
      cache_write_tokens: this.keepFirst(runs.cache_write_tokens, cache_write_tokens),
      cost_usd: this.keepFirst(runs.cost_usd, cost_usd),
    };

    await this.setRunRow(runId, values);

    const run: Types.Run = await this.getRun(runId);

    return run;
  }

  private async getRun(runId: string): Promise<Types.Run> {
    const [row]: Types.RunColumns[] = await this.db
      .select(runColumns)
      .from(stations)
      .leftJoin(runs, eq(runs.id, stations.id))
      .where(eq(stations.id, runId));

    const run: Types.Run = this.toRun(row);

    return run;
  }

  // NOTE: GET /v1/tickets/{id}/runs/{run_id}: one of the ticket's runs, with its output and reason
  async getStoredRun(ticketId: string, runId: string): Promise<Types.StoredRun | undefined> {
    const [row]: (Types.RunColumns & Types.RunOutcome)[] = await this.db
      .select({ ...runColumns, output: stations.output, reason: stations.reason })
      .from(stations)
      .leftJoin(runs, eq(runs.id, stations.id))
      .where(and(eq(stations.id, runId), eq(stations.ticket_id, ticketId)));

    if (!row) return undefined;

    const { output, reason }: Types.RunOutcome = row;
    const run: Types.Run = this.toRun(row);
    const stored: Types.StoredRun = { run, outcome: { output, reason } };

    return stored;
  }

  // NOTE: coalesce keeps the first value; a value not sent leaves the column out of the update
  private keepFirst(column: PgColumn, value?: string | number | null): SQL | undefined {
    if (value === undefined || value === null) return undefined;

    const filled: SQL = sql`coalesce(${column}, ${value})`;

    return filled;
  }

  // NOTE: before a ticket is deleted, so every runs row it leaves has an end; an ended station keeps its own
  async finishRuns(ticketId: string): Promise<void> {
    const now: number = Date.now();
    const hasEnded: SQL | undefined = inArray(stations.status, [...Types.ENDED_RUN_STATUSES]);
    const status: SQL<string> = sql<string>`case when ${hasEnded} then ${stations.status} else 'failed' end`;
    const finished: SQL<number> = sql<number>`case when ${hasEnded} then ${stations.modified} else ${now} end`;

    await this.db
      .update(runs)
      .set({ status, finished })
      .from(stations)
      .where(and(eq(stations.id, runs.id), eq(runs.ticket_id, ticketId), isNull(runs.finished)));
  }

  // NOTE: read apart from the run, so a locked ticket never loads the output documents of all its runs
  async getRunOutcome(runId: string): Promise<Types.RunOutcome> {
    const [outcome]: Types.RunOutcome[] = await this.db
      .select({ output: stations.output, reason: stations.reason })
      .from(stations)
      .where(eq(stations.id, runId));

    return outcome;
  }

  async getLatestSucceededOutput(
    ticketId: string,
    name: Types.AgentStation,
  ): Promise<Record<string, unknown> | undefined> {
    const run: Types.LatestRun | undefined = await this.getLatestSucceeded(ticketId, name);
    const output: Record<string, unknown> | undefined = run?.output ?? undefined;

    return output;
  }

  private async getLatestSucceeded(
    ticketId: string,
    name: Types.AgentStation,
  ): Promise<Types.LatestRun | undefined> {
    const [row]: Types.LatestRun[] = await this.db
      .select({ id: stations.id, output: stations.output })
      .from(stations)
      .where(
        and(
          eq(stations.ticket_id, ticketId),
          eq(stations.name, name),
          eq(stations.status, 'succeeded'),
        ),
      )
      .orderBy(desc(stations.attempt))
      .limit(1);

    return row;
  }

  // NOTE: only TicketsService calls it, and only with a higher level
  async updateRisk(ticketId: string, { level, reason }: Types.Risk): Promise<void> {
    await this.db
      .update(tickets)
      .set({ risk_level: level, risk_reason: reason, modified: Date.now() })
      .where(eq(tickets.id, ticketId));
  }

  // NOTE: those a succeeded plan run named, in place of the ticket's own
  async updateRepositories(ticketId: string, repositories: string[]): Promise<void> {
    await this.db
      .update(tickets)
      .set({ repositories, modified: Date.now() })
      .where(eq(tickets.id, ticketId));
  }

  // NOTE: one an earlier run reported moves to this run, so a report never fails on unique (repo, number)
  async upsertPullRequests(
    ticketId: string,
    runId: string,
    reported: Types.ReportedPullRequest[],
  ): Promise<PullRequestRow[]> {
    const taken: PullRequestRow[] = await this.listHeldElsewhere(ticketId, reported);
    const now: number = Date.now();
    const rows: NewPullRequestRow[] = reported.map(({ repo, number, url }) => ({
      id: randomUUID(),
      ticket_id: ticketId,
      run_id: runId,
      repo: repo.toLowerCase(),
      number,
      url,
      created: now,
      modified: now,
    }));

    await this.db
      .insert(pullRequests)
      .values(rows)
      .onConflictDoUpdate({
        target: [pullRequests.repo, pullRequests.number],
        // NOTE: an ended ticket's merge error is not the new run's; merged stays, it is GitHub's fact
        set: {
          ticket_id: ticketId,
          run_id: runId,
          url: sql`excluded.url`,
          merge_error: null,
          modified: now,
        },
      });

    return taken;
  }

  // NOTE: the reported pull requests a ticket still in the pipeline holds; a run cannot take them
  async listHeldByLiveTickets(
    ticketId: string,
    reported: Types.ReportedPullRequest[],
  ): Promise<PullRequestRow[]> {
    const live: SQL = inArray(tickets.status, [...Types.LIVE_TICKET_STATUSES]);
    const held: PullRequestRow[] = await this.listHeldElsewhere(ticketId, reported, live);

    return held;
  }

  // NOTE: the reported pull requests another ticket holds, of a ticket that also matches `where`
  private async listHeldElsewhere(
    ticketId: string,
    reported: Types.ReportedPullRequest[],
    where?: SQL,
  ): Promise<PullRequestRow[]> {
    const repos: string[] = reported.map(({ repo }) => repo.toLowerCase());
    const numbers: number[] = reported.map(({ number }) => number);

    const joined: Types.JoinedPullRequest[] = await this.db
      .select({ pull_requests: pullRequests })
      .from(pullRequests)
      .innerJoin(tickets, eq(tickets.id, pullRequests.ticket_id))
      .where(
        and(
          inArray(pullRequests.repo, repos),
          inArray(pullRequests.number, numbers),
          ne(pullRequests.ticket_id, ticketId),
          where,
        ),
      );

    const rows: PullRequestRow[] = joined.map(({ pull_requests }) => pull_requests);

    // NOTE: the query matches every repo with every number; keep the pairs reported
    const held: PullRequestRow[] = rows.filter((row) =>
      reported.some(({ repo, number }) => row.repo === repo.toLowerCase() && row.number === number),
    );

    return held;
  }

  // NOTE: those of its latest succeeded build run, and those merged before it; its merge waits for them
  async listPullRequests(ticketId: string): Promise<PullRequestRow[]> {
    const rows: PullRequestRow[] = await this.listPullRequestsOf([ticketId]);

    return rows;
  }

  // NOTE: in one query, by repo then number. A fix run reports only what was unmerged, so one merged before it
  // is kept; an unmerged one it did not report was replaced, and is dropped
  private async listPullRequestsOf(ticketIds: string[]): Promise<PullRequestRow[]> {
    if (isEmpty(ticketIds)) return [];

    const builds: SQLWrapper = this.db
      .selectDistinctOn([stations.ticket_id], { id: stations.id })
      .from(stations)
      .where(
        and(
          inArray(stations.ticket_id, ticketIds),
          eq(stations.name, 'build'),
          eq(stations.status, 'succeeded'),
        ),
      )
      .orderBy(stations.ticket_id, desc(stations.attempt));

    const rows: PullRequestRow[] = await this.db
      .select()
      .from(pullRequests)
      .where(
        and(
          inArray(pullRequests.ticket_id, ticketIds),
          or(isNotNull(pullRequests.merged), inArray(pullRequests.run_id, builds)),
        ),
      )
      .orderBy(pullRequests.repo, pullRequests.number);

    return rows;
  }

  // NOTE: repo is matched lower-cased, as it is stored
  async getPullRequest(repo: string, number: number): Promise<PullRequestRow | undefined> {
    const [row]: PullRequestRow[] = await this.db
      .select()
      .from(pullRequests)
      .where(and(eq(pullRequests.repo, repo.toLowerCase()), eq(pullRequests.number, number)));

    return row;
  }

  // NOTE: also clears the merge_error a failed merge left; keeps when it was first seen merged
  async setMerged(pullRequestId: string): Promise<void> {
    const now: number = Date.now();
    const merged: SQL = sql`coalesce(${pullRequests.merged}, ${now})`;

    await this.db
      .update(pullRequests)
      .set({ merged, merge_error: null, modified: now })
      .where(eq(pullRequests.id, pullRequestId));
  }

  async setMergeError(pullRequestId: string, mergeError: string): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({ merge_error: mergeError, modified: Date.now() })
      .where(eq(pullRequests.id, pullRequestId));
  }

  // NOTE: answers false for a delivery already saved, so a redelivery changes nothing
  async saveDelivery(provider: string, deliveryId: string): Promise<boolean> {
    const saved: Types.SavedDelivery[] = await this.db
      .insert(webhookDeliveries)
      .values({ id: randomUUID(), provider, delivery_id: deliveryId, created: Date.now() })
      .onConflictDoNothing({ target: [webhookDeliveries.provider, webhookDeliveries.delivery_id] })
      .returning({ id: webhookDeliveries.id });

    const isNew: boolean = !isEmpty(saved);

    return isNew;
  }

  async createGate(ticketId: string, kind: Types.GateKind): Promise<Types.Gate> {
    const created: number = Date.now();

    const [row]: GateRow[] = await this.db
      .insert(gates)
      .values({
        id: randomUUID(),
        ticket_id: ticketId,
        kind,
        status: 'open',
        created,
        modified: created,
      })
      .returning();

    const gate: Types.Gate = this.toGate(row);

    return gate;
  }

  async getGate(gateId: string): Promise<Types.Gate | undefined> {
    const [row]: GateRow[] = await this.db.select().from(gates).where(eq(gates.id, gateId));

    if (!row) return undefined;

    const gate: Types.Gate = this.toGate(row);

    return gate;
  }

  // NOTE: undefined when the gate is no longer open; TicketsService checked it under the lock
  async decideGate(
    gateId: string,
    input: Types.DecideGateInput,
    decidedBy: string,
  ): Promise<Types.Gate | undefined> {
    const { status, comment }: Types.DecideGateInput = input;
    const decided: number = Date.now();

    const [row]: GateRow[] = await this.db
      .update(gates)
      .set({ status, decided_by: decidedBy, decided, comment, modified: decided })
      .where(and(eq(gates.id, gateId), eq(gates.status, 'open')))
      .returning();

    const gate: Types.Gate | undefined = row ? this.toGate(row) : undefined;

    return gate;
  }

  async getLatestGate(
    ticketId: string,
    kind: Types.GateKind,
    status: Types.GateStatus,
  ): Promise<GateRow | undefined> {
    const [row]: GateRow[] = await this.db
      .select()
      .from(gates)
      .where(and(eq(gates.ticket_id, ticketId), eq(gates.kind, kind), eq(gates.status, status)))
      .orderBy(desc(gates.created))
      .limit(1);

    return row;
  }

  // NOTE: runs of a cancelled or waiting ticket, or of a station it left, cannot move it; done stays in
  async listOverdueRuns(
    requestedBefore: number,
    runningBefore: number,
  ): Promise<Types.OverdueRun[]> {
    const overdue: Types.OverdueRun[] = await this.db
      .select({ id: stations.id, ticket_id: tickets.id })
      .from(stations)
      .innerJoin(tickets, eq(tickets.id, stations.ticket_id))
      .where(
        and(
          // NOTE: a done ticket's run, still open when it was merged, times out too; the ticket stays done
          or(
            and(eq(tickets.status, 'in_progress'), eq(tickets.station, stations.name)),
            eq(tickets.status, 'done'),
          ),
          or(
            and(eq(stations.status, 'requested'), lt(stations.created, requestedBefore)),
            and(eq(stations.status, 'running'), lt(stations.modified, runningBefore)),
          ),
        ),
      )
      .limit(Runs.SWEEP_LIMIT);

    return overdue;
  }

  // NOTE: TicketsService.isMergePending defines merge-pending too; change both together
  async listMergePending(modifiedBefore: number): Promise<string[]> {
    const openRun: SQLWrapper = this.db
      .select({ id: stations.id })
      .from(stations)
      .where(
        and(
          eq(stations.ticket_id, tickets.id),
          inArray(stations.status, [...Types.OPEN_RUN_STATUSES]),
        ),
      );

    const rows: Pick<TicketRow, 'id'>[] = await this.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(
        and(
          eq(tickets.status, 'in_progress'),
          eq(tickets.station, 'review'),
          lt(tickets.modified, modifiedBefore),
          notExists(openRun),
        ),
      )
      .orderBy(asc(tickets.modified))
      .limit(Runs.SWEEP_LIMIT);

    const ids: string[] = rows.map(({ id }) => id);

    return ids;
  }

  // NOTE: marks the ticket as just moved, so the merge sweep of other replicas skips it
  async touch(ticketId: string): Promise<void> {
    await this.db.update(tickets).set({ modified: Date.now() }).where(eq(tickets.id, ticketId));
  }

  private toRun(row: Types.RunColumns): Types.Run {
    const { job_name, started, finished, created, modified }: Types.RunColumns = row;
    const record: Types.StationRecord = this.toStationRecord(row);
    const usage: Types.RunUsageRecord = this.toUsage(row);
    const usageFields: string[] = Object.keys(usage);
    const hasUsage: boolean = !isEmpty(usageFields);
    const run: Types.Run = {
      ...record,
      ...(job_name && { job_name }),
      ...(hasUsage && { usage }),
      ...(started !== null && { started }),
      ...(finished !== null && { finished }),
      created,
      modified,
    };

    return run;
  }

  // NOTE: the report's names for the runs row's usage columns, each left out when it is null
  private toUsage(row: Types.RunRowSaved): Types.RunUsageRecord {
    const { model, input_tokens, output_tokens, reasoning_tokens }: Types.RunRowSaved = row;
    const { cache_read_tokens, cache_write_tokens, cost_usd }: Types.RunRowSaved = row;
    const usage: Types.RunUsageRecord = {
      ...(model !== null && { model }),
      ...(input_tokens !== null && { input_tokens }),
      ...(output_tokens !== null && { output_tokens }),
      ...(reasoning_tokens !== null && { reasoning_tokens }),
      ...(cache_read_tokens !== null && { cache_read_tokens }),
      ...(cache_write_tokens !== null && { cache_write_tokens }),
      ...(cost_usd !== null && { cost: cost_usd }),
    };

    return usage;
  }

  // NOTE: cost_usd is left out while the run has none (GM-033)
  private toStationRecord({
    id,
    name,
    status,
    attempt,
    cost_usd,
  }: Types.RunColumns | Types.Run): Types.StationRecord {
    const record: Types.StationRecord = Types.stationRecordSchema.parse({
      id,
      name,
      status,
      attempt,
      ...(this.hasCost(cost_usd) && { cost_usd }),
    });

    return record;
  }

  private hasCost(cost_usd?: number | null): cost_usd is number {
    const hasCost: boolean = cost_usd !== null && cost_usd !== undefined;

    return hasCost;
  }

  private toGate(row: GateRow): Types.Gate {
    const { decided_by, decided, comment, created, modified, ...rest }: GateRow = row;

    const gate: Types.Gate = Types.gateSchema.parse({
      ...rest,
      ...(decided_by && { decided_by }),
      ...(decided && { decided: new Date(decided).toISOString() }),
      ...(comment && { comment }),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return gate;
  }

  private toOpenGate(row: GateRow | null): Types.OpenGate | undefined {
    if (!row) return undefined;

    const { id, kind, created }: GateRow = row;
    const gate: Types.OpenGate = Types.openGateSchema.parse({
      id,
      kind,
      created: new Date(created).toISOString(),
    });

    return gate;
  }

  // NOTE: the ticket's pipeline id, with the config and version of its copy
  private toPipelineRef({
    pipeline_id,
    pipeline_config,
    pipeline_version,
  }: Types.TicketColumns): Types.TicketPipeline {
    const pipeline: Types.TicketPipeline = {
      id: pipeline_id,
      config: pipeline_config,
      version: pipeline_version,
    };

    return pipeline;
  }

  private toTicket(
    row: Types.CostedTicket,
    runs: Types.Run[],
    pulls: PullRequestRow[],
    attached: Artifact[],
  ): Types.Ticket {
    const stationRecords: Types.StationRecord[] = runs.map((run) => this.toStationRecord(run));
    const summary: Types.TicketSummary = this.toSummary(row, pulls);

    const ticket: Types.Ticket = Types.ticketSchema.parse({
      ...summary,
      stations: stationRecords,
      artifacts: attached,
    });

    return ticket;
  }

  // NOTE: `pulls` may hold other tickets' pull requests too, as the list reads them all at once
  private toSummary(row: Types.CostedTicket, pulls: PullRequestRow[]): Types.TicketSummary {
    const ticketId: string = row.ticket.id;
    const own: PullRequestRow[] = pulls.filter(({ ticket_id }) => ticket_id === ticketId);
    const pull_requests: Types.TicketPullRequest[] = own.map((pull) =>
      this.toTicketPullRequest(pull),
    );
    const summary: Types.TicketSummary = {
      ...this.toFields(row),
      pull_requests,
      cost_usd: row.cost_usd,
    };

    return summary;
  }

  private toTicketPullRequest({
    repo,
    number,
    url,
    merged,
    merge_error,
  }: PullRequestRow): Types.TicketPullRequest {
    const pull: Types.TicketPullRequest = Types.ticketPullRequestSchema.parse({
      repo,
      number,
      url,
      ...(merged && { merged: new Date(merged).toISOString() }),
      ...(merge_error && { merge_error }),
    });

    return pull;
  }

  private toFields({ ticket, gate }: Types.TicketWithGate): Types.TicketFields {
    const {
      pipeline_version: _version,
      pipeline_config: _config,
      pipeline_id: _id,
      risk_reason,
      project_id,
      risk_level,
      priority,
      modified,
      created,
      ...rest
    }: Types.TicketColumns = ticket;

    const openGate: Types.OpenGate | undefined = this.toOpenGate(gate);
    const pipeline: Types.TicketPipeline = this.toPipelineRef(ticket);

    const fields: Types.TicketFields = Types.ticketFieldsSchema.parse({
      ...rest,
      ...(openGate && { gate: openGate }),
      pipeline,
      ...(risk_level && {
        risk: { level: risk_level, ...(risk_reason && { reason: risk_reason }) },
      }),
      ...(priority && { priority }),
      ...(project_id && { project_id }),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return fields;
  }
}
