import {
  ticketPullRequestSchema,
  LIVE_TICKET_STATUSES,
  stationRecordSchema,
  ReportedPullRequest,
  ticketFieldsSchema,
  OPEN_RUN_STATUSES,
  TicketPullRequest,
  CreateTicketInput,
  DecideGateInput,
  PipelineTicket,
  openGateSchema,
  TicketSummary,
  StationRecord,
  TicketFilters,
  AgentStation,
  TicketFields,
  ticketSchema,
  TicketState,
  GateStatus,
  RunOutcome,
  OverdueRun,
  gateSchema,
  RunReport,
  GateKind,
  OpenGate,
  Ticket,
  Risk,
  Gate,
  Run,
} from './tickets.types';
import {
  webhookDeliveries,
  ticketArtifacts,
  ticketsKeySeq,
  pullRequests,
  artifacts,
  stations,
  tickets,
  gates,
} from '../../integrations/postgres/postgres.definitions';
import { arrayContains, notExists, inArray, desc, and, asc, eq, lt, ne, or } from 'drizzle-orm';
import { NewPullRequestRow, PullRequestRow } from '../../integrations/postgres/postgres.types';
import { TicketArtifactRow, ArtifactRow } from '../../integrations/postgres/postgres.types';
import { StationRow, TicketRow, GateRow } from '../../integrations/postgres/postgres.types';
import { toArtifact, Artifact } from '../artifacts/artifacts.types';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { ArtifactsModel } from '../artifacts/artifacts.model';
import { LockConfig, PgColumn } from 'drizzle-orm/pg-core';
import { Database, Runs } from '../../helpers/constants';
import { Postgres } from '../../integrations/postgres';
import { SQLWrapper, sql, SQL } from 'drizzle-orm';
import { isEmpty } from '../../helpers/utils';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';

type RunColumns = Pick<StationRow, 'id' | 'name' | 'status' | 'attempt' | 'created' | 'modified'>;

type TicketWithGate = { ticket: TicketRow; gate: GateRow | null };

type LatestRun = Pick<StationRow, 'id' | 'output'>;

// NOTE: a ticket's open gate, by its id or, in the list's join, its column. gates_open_idx allows one
// per kind; one per ticket holds because a gate opens only on waiting, and waiting ends at its decision
function openGateOf(ticketId: string | typeof tickets.id): SQL | undefined {
  const where: SQL | undefined = and(eq(gates.ticket_id, ticketId), eq(gates.status, 'open'));

  return where;
}

// NOTE: the station columns a run carries; `output` is read only where it is needed
const runColumns = {
  id: stations.id,
  name: stations.name,
  status: stations.status,
  attempt: stations.attempt,
  created: stations.created,
  modified: stations.modified,
};

export class TicketsModel {
  constructor(private readonly db: Postgres) {}

  /**
   * Runs `work` in one transaction, with a model bound to it. Everything `work` writes commits
   * together or not at all. A lock wait over Database.LOCK_TIMEOUT_MS throws and rolls it back; the
   * pool's statement_timeout bounds every statement.
   */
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

  /**
   * Saves a submitted ticket as ready at intake. The key number is taken from the sequence inside
   * the insert itself, so a failed insert saves nothing and only leaves a gap in the numbers.
   */
  async create(input: CreateTicketInput, user_id: string): Promise<PipelineTicket> {
    const { title, description, origin, risk, repositories, priority, dod, project_id } = input;
    const { type = 'triage', tags = [] } = input;

    const created: number = Date.now();
    const key = sql`${env.TICKET_KEY_PREFIX} || '-' || nextval(${ticketsKeySeq.seqName})`;

    const [row]: TicketRow[] = await this.db
      .insert(tickets)
      .values({
        id: randomUUID(),
        key,
        title,
        description,
        type,
        status: 'ready',
        origin,
        risk_level: risk?.level,
        risk_reason: risk?.reason,
        repositories,
        tags,
        priority,
        dod,
        project_id,
        pipeline_id: randomUUID(),
        user_id,
        station: 'intake',
        auto_approve: false,
        config_version: 1,
        created,
        modified: created,
      })
      .returning();

    const ticket: PipelineTicket = { ...this.toFields({ ticket: row, gate: null }), stations: [] };

    return ticket;
  }

  async getById(ticketId: string): Promise<Ticket | undefined> {
    const [row]: TicketRow[] = await this.db.select().from(tickets).where(eq(tickets.id, ticketId));

    if (!row) return undefined;

    const runs: Run[] = await this.listRuns(ticketId);
    const gate: GateRow | null = await this.getOpenGate(ticketId);
    const pulls: PullRequestRow[] = await this.listPullRequests(ticketId);
    const attached: Artifact[] = await this.listArtifacts(ticketId);
    const ticket: Ticket = this.toTicket({ ticket: row, gate }, runs, pulls, attached);

    return ticket;
  }

  /**
   * Reads the ticket and locks its row until the transaction ends (SELECT ... FOR UPDATE), so
   * changes to one ticket run one at a time. With `skipLocked`, answers undefined for a ticket
   * another transaction holds instead of waiting for it. Only useful inside `transaction`.
   */
  async getByIdForUpdate(
    ticketId: string,
    skipLocked: boolean,
  ): Promise<PipelineTicket | undefined> {
    const lock: LockConfig = skipLocked ? { skipLocked } : {};

    const [row]: TicketRow[] = await this.db
      .select()
      .from(tickets)
      .where(eq(tickets.id, ticketId))
      .for('update', lock);

    if (!row) return undefined;

    const runs: Run[] = await this.listRuns(ticketId);
    // NOTE: not joined: after a lock wait Postgres re-reads the locked row, not the joined one
    const gate: GateRow | null = await this.getOpenGate(ticketId);
    const ticket: PipelineTicket = { ...this.toFields({ ticket: row, gate }), stations: runs };

    return ticket;
  }

  private async getOpenGate(ticketId: string): Promise<GateRow | null> {
    const [row]: GateRow[] = await this.db.select().from(gates).where(openGateOf(ticketId));
    const gate: GateRow | null = row ?? null;

    return gate;
  }

  private async listRuns(ticketId: string): Promise<Run[]> {
    const rows: RunColumns[] = await this.db
      .select(runColumns)
      .from(stations)
      .where(eq(stations.ticket_id, ticketId))
      .orderBy(stations.created, stations.attempt);

    const runs: Run[] = rows.map((row) => this.toRun(row));

    return runs;
  }

  // NOTE: the ticket's artifacts in the order they were attached; ties are ordered by artifact id
  private async listArtifacts(ticketId: string): Promise<Artifact[]> {
    const on: SQL = eq(artifacts.id, ticketArtifacts.artifact_id);
    const where: SQL = eq(ticketArtifacts.ticket_id, ticketId);

    const rows: { artifact: ArtifactRow }[] = await this.db
      .select({ artifact: artifacts })
      .from(ticketArtifacts)
      .innerJoin(artifacts, on)
      .where(where)
      .orderBy(ticketArtifacts.created, ticketArtifacts.artifact_id);

    const attached: Artifact[] = rows.map(({ artifact }) => toArtifact(artifact));

    return attached;
  }

  /**
   * One page of tickets without their station records, so there is no query per ticket.
   * Ties are ordered by id, so rows with the same timestamp keep a stable order between pages.
   * The total comes from the same query (count(*) over()), so it matches the returned rows.
   */
  async list(
    filters: TicketFilters,
    { limit, offset, sort, sortBy }: Pagination,
  ): Promise<{ data: TicketSummary[]; total: number }> {
    const column: PgColumn = this.isModified(sortBy) ? tickets.modified : tickets.created;
    const order: typeof asc = this.isAsc(sort) ? asc : desc;
    const where: SQL | undefined = this.toWhere(filters);

    const rows: (TicketWithGate & { total: number })[] = await this.db
      .select({ ticket: tickets, gate: gates, total: sql<number>`count(*) over()`.mapWith(Number) })
      .from(tickets)
      .leftJoin(gates, openGateOf(tickets.id))
      .where(where)
      .orderBy(order(column), order(tickets.id))
      .limit(limit)
      .offset(offset);

    const ids: string[] = rows.map(({ ticket }) => ticket.id);
    const pulls: PullRequestRow[] = await this.listLatestPullRequests(ids);
    const data: TicketSummary[] = rows.map((row) => this.toSummary(row, pulls));

    // NOTE: the total is read from the first row; a page with no rows needs its own count
    const total: number = rows.length ? rows[0].total : await this.db.$count(tickets, where);

    return { data, total };
  }

  private isModified(sortBy: string): boolean {
    return sortBy === 'modified';
  }

  private isAsc(sort: SortOrder): boolean {
    return sort === 'asc';
  }

  private toWhere(filters: TicketFilters): SQL | undefined {
    const { status, station, risk, tag, user_id, project_id } = filters;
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

  /**
   * Deletes only the ticket row; its stations go with it through ON DELETE CASCADE.
   * Answers false when no ticket has that id.
   */
  async deleteById(ticketId: string): Promise<boolean> {
    const deleted: Pick<TicketRow, 'id'>[] = await this.db
      .delete(tickets)
      .where(eq(tickets.id, ticketId))
      .returning({ id: tickets.id });

    return deleted.length > 0;
  }

  /** Moves the ticket and answers it with `runs`, its runs after the move, and its open gate. */
  async updateState(ticketId: string, state: TicketState, runs: Run[]): Promise<Ticket> {
    const { status, station } = state;

    const [row]: TicketRow[] = await this.db
      .update(tickets)
      .set({ status, station, modified: Date.now() })
      .where(eq(tickets.id, ticketId))
      .returning();

    const gate: GateRow | null = await this.getOpenGate(ticketId);
    const pulls: PullRequestRow[] = await this.listPullRequests(ticketId);
    const attached: Artifact[] = await this.listArtifacts(ticketId);
    const ticket: Ticket = this.toTicket({ ticket: row, gate }, runs, pulls, attached);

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

  /** Deletes only the link, never the artifact. Answers false when the ticket has no such link. */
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

  async createRun(ticketId: string, name: AgentStation, attempt: number): Promise<Run> {
    const created: number = Date.now();

    const [row]: RunColumns[] = await this.db
      .insert(stations)
      .values({
        id: randomUUID(),
        ticket_id: ticketId,
        name,
        status: 'requested',
        attempt,
        created,
        modified: created,
      })
      .returning(runColumns);

    const run: Run = this.toRun(row);

    return run;
  }

  /**
   * Records a report on a run that is still open. An ended run is never updated, which is what keeps
   * `modified` its end time and a repeated report a no-op.
   */
  async updateRun(runId: string, { status, output, reason }: RunReport): Promise<Run> {
    const [row]: RunColumns[] = await this.db
      .update(stations)
      .set({ status, output, reason, modified: Date.now() })
      .where(and(eq(stations.id, runId), inArray(stations.status, [...OPEN_RUN_STATUSES])))
      .returning(runColumns);

    const run: Run = this.toRun(row);

    return run;
  }

  // NOTE: read apart from the run, so a locked ticket never loads the output documents of all its runs
  async getRunOutcome(runId: string): Promise<RunOutcome> {
    const [outcome]: RunOutcome[] = await this.db
      .select({ output: stations.output, reason: stations.reason })
      .from(stations)
      .where(eq(stations.id, runId));

    return outcome;
  }

  /** The output document of the station's latest succeeded run. */
  async getLatestSucceededOutput(
    ticketId: string,
    name: AgentStation,
  ): Promise<Record<string, unknown> | undefined> {
    const run: LatestRun | undefined = await this.getLatestSucceeded(ticketId, name);
    const output: Record<string, unknown> | undefined = run?.output ?? undefined;

    return output;
  }

  private async getLatestSucceeded(
    ticketId: string,
    name: AgentStation,
  ): Promise<LatestRun | undefined> {
    const [row]: LatestRun[] = await this.db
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

  /** Raises the ticket's risk; only the orchestrator calls it, and only with a higher level. */
  async updateRisk(ticketId: string, { level, reason }: Risk): Promise<void> {
    await this.db
      .update(tickets)
      .set({ risk_level: level, risk_reason: reason, modified: Date.now() })
      .where(eq(tickets.id, ticketId));
  }

  /**
   * Saves the pull requests a code run opened, repo lower-cased. One that an earlier run (of any
   * ticket) reported moves to this run, so a report never fails on the unique (repo, number).
   * Answers those it took from another ticket, as they were.
   */
  async upsertPullRequests(
    ticketId: string,
    runId: string,
    reported: ReportedPullRequest[],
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
    reported: ReportedPullRequest[],
  ): Promise<PullRequestRow[]> {
    const live: SQL = inArray(tickets.status, [...LIVE_TICKET_STATUSES]);
    const held: PullRequestRow[] = await this.listHeldElsewhere(ticketId, reported, live);

    return held;
  }

  // NOTE: the reported pull requests another ticket holds, of a ticket that also matches `where`
  private async listHeldElsewhere(
    ticketId: string,
    reported: ReportedPullRequest[],
    where?: SQL,
  ): Promise<PullRequestRow[]> {
    const repos: string[] = reported.map(({ repo }) => repo.toLowerCase());
    const numbers: number[] = reported.map(({ number }) => number);

    const joined: { pull_requests: PullRequestRow }[] = await this.db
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

  /** The pull requests of the ticket's latest succeeded build run, the ones its merge waits for. */
  async listPullRequests(ticketId: string): Promise<PullRequestRow[]> {
    const rows: PullRequestRow[] = await this.listLatestPullRequests([ticketId]);

    return rows;
  }

  // NOTE: those of each ticket's latest succeeded build run, in one query, by repo then number
  private async listLatestPullRequests(ticketIds: string[]): Promise<PullRequestRow[]> {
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
      .where(inArray(pullRequests.run_id, builds))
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
    const saved: { id: string }[] = await this.db
      .insert(webhookDeliveries)
      .values({ id: randomUUID(), provider, delivery_id: deliveryId, created: Date.now() })
      .onConflictDoNothing({ target: [webhookDeliveries.provider, webhookDeliveries.delivery_id] })
      .returning({ id: webhookDeliveries.id });

    const isNew: boolean = !isEmpty(saved);

    return isNew;
  }

  async createGate(ticketId: string, kind: GateKind): Promise<Gate> {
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

    const gate: Gate = this.toGate(row);

    return gate;
  }

  async getGate(gateId: string): Promise<Gate | undefined> {
    const [row]: GateRow[] = await this.db.select().from(gates).where(eq(gates.id, gateId));

    if (!row) return undefined;

    const gate: Gate = this.toGate(row);

    return gate;
  }

  /** Closes an open gate with a person's decision; the orchestrator checked it is open under the lock. */
  // NOTE: undefined when the gate is no longer open
  async decideGate(
    gateId: string,
    input: DecideGateInput,
    decidedBy: string,
  ): Promise<Gate | undefined> {
    const { status, comment } = input;
    const decided: number = Date.now();

    const [row]: GateRow[] = await this.db
      .update(gates)
      .set({ status, decided_by: decidedBy, decided, comment, modified: decided })
      .where(and(eq(gates.id, gateId), eq(gates.status, 'open')))
      .returning();

    const gate: Gate | undefined = row ? this.toGate(row) : undefined;

    return gate;
  }

  async getLatestGate(
    ticketId: string,
    kind: GateKind,
    status: GateStatus,
  ): Promise<GateRow | undefined> {
    const [row]: GateRow[] = await this.db
      .select()
      .from(gates)
      .where(and(eq(gates.ticket_id, ticketId), eq(gates.kind, kind), eq(gates.status, status)))
      .orderBy(desc(gates.created))
      .limit(1);

    return row;
  }

  /**
   * Runs of in-progress tickets still requested that were created before `requestedBefore`, and
   * still running that started (moved to running) before `runningBefore`, up to Runs.SWEEP_LIMIT.
   * Runs of tickets that are cancelled, done or waiting, and runs of a station the ticket has left,
   * are left out: they can no longer move the ticket.
   */
  async listOverdueRuns(requestedBefore: number, runningBefore: number): Promise<OverdueRun[]> {
    const runs: OverdueRun[] = await this.db
      .select({ id: stations.id, ticket_id: stations.ticket_id })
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

    return runs;
  }

  /**
   * Tickets still waiting for their merge (in progress at review with no open run) that last moved
   * before `modifiedBefore`, up to Runs.SWEEP_LIMIT: their merge was cut short, e.g. by a crash.
   * TicketsService.isMergePending defines merge-pending too; change both together.
   */
  async listMergePending(modifiedBefore: number): Promise<string[]> {
    const openRun: SQLWrapper = this.db
      .select({ id: stations.id })
      .from(stations)
      .where(
        and(eq(stations.ticket_id, tickets.id), inArray(stations.status, [...OPEN_RUN_STATUSES])),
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

  private toRun(row: RunColumns): Run {
    const { created, modified } = row;
    const run: Run = { ...this.toStationRecord(row), created, modified };

    return run;
  }

  private toStationRecord({ id, name, status, attempt }: RunColumns | Run): StationRecord {
    const record: StationRecord = stationRecordSchema.parse({ id, name, status, attempt });

    return record;
  }

  private toGate(row: GateRow): Gate {
    const { decided, created, modified, ...rest } = row;

    const gate: Gate = gateSchema.parse({
      ...rest,
      decided: decided ? new Date(decided).toISOString() : null,
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return gate;
  }

  private toOpenGate(row: GateRow | null): OpenGate | null {
    if (!row) return null;

    const { id, kind, created } = row;
    const gate: OpenGate = openGateSchema.parse({
      id,
      kind,
      created: new Date(created).toISOString(),
    });

    return gate;
  }

  private toTicket(
    row: TicketWithGate,
    runs: Run[],
    pulls: PullRequestRow[],
    attached: Artifact[],
  ): Ticket {
    const stationRecords: StationRecord[] = runs.map((run) => this.toStationRecord(run));
    const summary: TicketSummary = this.toSummary(row, pulls);

    const ticket: Ticket = ticketSchema.parse({
      ...summary,
      stations: stationRecords,
      artifacts: attached,
    });

    return ticket;
  }

  // NOTE: `pulls` may hold other tickets' pull requests too, as the list reads them all at once
  private toSummary(row: TicketWithGate, pulls: PullRequestRow[]): TicketSummary {
    const ticketId: string = row.ticket.id;
    const own: PullRequestRow[] = pulls.filter(({ ticket_id }) => ticket_id === ticketId);
    const pull_requests: TicketPullRequest[] = own.map((pull) => this.toTicketPullRequest(pull));
    const summary: TicketSummary = { ...this.toFields(row), pull_requests };

    return summary;
  }

  private toTicketPullRequest({
    repo,
    number,
    url,
    merged,
    merge_error,
  }: PullRequestRow): TicketPullRequest {
    const pull: TicketPullRequest = ticketPullRequestSchema.parse({
      repo,
      number,
      url,
      merged: merged ? new Date(merged).toISOString() : null,
      merge_error,
    });

    return pull;
  }

  private toFields({ ticket, gate }: TicketWithGate): TicketFields {
    const { risk_level, risk_reason, priority, project_id, created, modified, ...rest } = ticket;

    const fields: TicketFields = ticketFieldsSchema.parse({
      ...rest,
      gate: this.toOpenGate(gate),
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
