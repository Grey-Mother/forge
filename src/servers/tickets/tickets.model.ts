import {
  NewPullRequestRow,
  TicketArtifactRow,
  PlanCommentRow,
  PullRequestRow,
  TicketWaitRow,
  NewTicketRow,
  RunEventRow,
  TicketRow,
  GateRow,
  RunRow,
} from '../../integrations/postgres/postgres.types';
import {
  artifactSummaryColumns,
  webhookDeliveries,
  ticketArtifacts,
  ticketsKeySeq,
  pullRequests,
  runEvents,
  artifacts,
  tickets,
  gates,
  runs,
} from '../../integrations/postgres/postgres.definitions';
import { arrayContains, isNotNull, notExists, inArray, isNull, exists, desc } from 'drizzle-orm';
import { planComments, ticketWaits } from '../../integrations/postgres/postgres.definitions';
import { getTableColumns, SQLWrapper, sql, SQL, and, asc, eq, ne, or } from 'drizzle-orm';
import { aiCredentials, users } from '../../integrations/postgres/postgres.definitions';
import { SealedToken, AiProvider } from '../ai-credentials/ai-credentials.types';
import { PgUpdateSetSource, LockConfig, PgColumn } from 'drizzle-orm/pg-core';
import { toArtifactSummary, toLogin, isEmpty } from '../../helpers/utils';
import { ChecksStatus } from '../../integrations/github/github.types';
import { artifactTicketColumns } from '../artifacts/artifacts.model';
import { LocalUser, Database, Runs } from '../../helpers/constants';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { ArtifactSummary } from '../artifacts/artifacts.types';
import { ArtifactsModel } from '../artifacts/artifacts.model';
import { BuildAliasTable, alias } from 'drizzle-orm/pg-core';
import { Postgres } from '../../integrations/postgres';
import { Pipeline } from '../pipeline/pipeline.types';
import { ModelsModel } from '../models/models.model';
import { lte, gt, lt } from 'drizzle-orm';
import * as Types from './tickets.types';
import { ZodSafeParseResult } from 'zod';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { QueryResult } from 'pg';

// NOTE: the one status that makes a gate the ticket's open one, in SQL and in code alike
const OPEN: GateRow['status'] = 'open';

// NOTE: at most one per ticket: a gate opens only on waiting, and waiting ends at its decision
function openGateOf(ticketId: string | typeof tickets.id): SQL | undefined {
  const where: SQL | undefined = and(eq(gates.ticket_id, ticketId), eq(gates.status, OPEN));

  return where;
}

const { pipeline: _pipeline, ...ownColumns } = getTableColumns(tickets);

// NOTE: a ticket without its pipeline copy, which is tens of KB: only the copy's config and version are read
const ticketColumns = {
  ...ownColumns,
  pipeline_config: sql<string>`${tickets.pipeline}->>'config'`,
  pipeline_version: sql<number>`(${tickets.pipeline}->>'version')::int`,
};

// NOTE: `output` is read only where it is needed, so a ticket's runs never load their documents
const {
  ticket_key: _key,
  ticket_id: _ticketId,
  output: _output,
  reason: _reason,
  has_events: _hasEvents,
  ...runColumns
} = getTableColumns(runs);

// NOTE: plain SQL, so the subquery keeps its qualified columns; numeric, so money is never a float in SQL
const sumOfTicketRuns: string = `select sum("runs"."cost_usd") from "runs" where "runs"."ticket_id" = "tickets"."id"`;
const ticketCost: SQL<number> = sql<number>`coalesce((${sql.raw(sumOfTicketRuns)}), 0)`.mapWith(
  Number,
);

// NOTE: plain SQL too; a wait for a ticket outside the task's epic has no number
const waitsOfPart: string = `select json_agg(json_build_object('status', "waited"."status", 'part_number',
    case when "waited"."parent_id" = "tickets"."parent_id" then "waited"."part_number" end))
  from "ticket_waits" join "tickets" as "waited" on "waited"."id" = "ticket_waits"."waits_for_id"
  where "ticket_waits"."ticket_id" = "tickets"."id"`;

const partWaits: SQL<Types.PartRow['waits']> = sql<
  Types.PartRow['waits']
>`coalesce((${sql.raw(waitsOfPart)}), '[]'::json)`;

const highestPart: string = `select max("part"."part_number") from "tickets" as "part" where "part"."parent_id" = "tickets"."id"`;
const partsTotal: SQL<number | null> = sql<number | null>`(${sql.raw(highestPart)})`;

// NOTE: the epic of a task, as both are rows of one table
const epics: BuildAliasTable<typeof tickets, 'epic'> = alias(tickets, 'epic');

// NOTE: a ticket is a task with both an epic and a number
function isPartOf(epicIds: string[]): SQL | undefined {
  const where: SQL | undefined = and(
    inArray(tickets.parent_id, epicIds),
    isNotNull(tickets.part_number),
  );

  return where;
}

// NOTE: the top of a board column now, as the SQL default too; midpoints collide after about 20 drops in one gap
export function toTopRank(epochMs: number): number {
  const rank: number = -epochMs;

  return rank;
}

// NOTE: by the number in the key, so GM-9 comes before GM-10
function byKey(first: Types.LinkedTicket, second: Types.LinkedTicket): number {
  const order: number = first.key.localeCompare(second.key, 'en', { numeric: true });

  return order;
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

  // NOTE: as artifacts(), for what admins saved for the agents
  settings(): ModelsModel {
    const model: ModelsModel = new ModelsModel(this.db);

    return model;
  }

  // NOTE: the key number comes from the sequence inside the insert, so a failed insert only leaves a gap
  async create(
    input: Types.CreateTicketInput,
    user_id: string,
    pipeline: Pipeline,
    family?: Types.NewPart,
  ): Promise<Types.PipelineTicket> {
    const values: NewTicketRow = this.toNewRow(input, user_id, pipeline, family);

    const [row]: Types.TicketColumns[] = await this.db
      .insert(tickets)
      .values(values)
      .returning(ticketColumns);

    const ticket: Types.PipelineTicket = {
      ...this.toFields({ ticket: row, gate: null }),
      runs: [],
      copy: pipeline,
      checks_rounds: row.checks_rounds,
    };

    return ticket;
  }

  // NOTE: a new ticket is ready at intake, stamped with the pipeline it will run
  private toNewRow(
    input: Types.CreateTicketInput,
    user_id: string,
    pipeline: Pipeline,
    family?: Types.NewPart,
  ): NewTicketRow {
    const { risk, type = 'triage', tags = [], ...fields }: Types.CreateTicketInput = input;
    const { repositories = [] }: Types.CreateTicketInput = input;
    const created: number = Date.now();
    const key: SQL = sql`${env.TICKET_KEY_PREFIX} || '-' || nextval(${ticketsKeySeq.seqName})`;
    const values: NewTicketRow = {
      ...fields,
      ...family,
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
    // NOTE: read apart, as row keeps it: toFields takes the whole row and drops it
    const { cost_cap_usd, checks_rounds, parent_id }: Types.LockedTicketColumns = locked;
    const runs: Types.Run[] = await this.listRuns(ticketId);
    // NOTE: not joined: after a lock wait Postgres re-reads the locked row, not the joined one
    const gate: GateRow | null = this.openGateIn(await this.listGateRows(ticketId));
    const ticket: Types.PipelineTicket = {
      ...this.toFields({ ticket: row, gate }),
      runs,
      copy,
      checks_rounds,
      ...(cost_cap_usd !== null && { cost_cap_usd }),
      ...(parent_id && { parent_id }),
    };

    return ticket;
  }

  // NOTE: its own query after the update, so the cost counts the run this transaction just ended
  async getCost(ticketId: string): Promise<number> {
    const [{ cost_usd }]: Types.TicketCost[] = await this.db
      .select({ cost_usd: ticketCost })
      .from(tickets)
      .where(eq(tickets.id, ticketId));

    return cost_usd;
  }

  // NOTE: the next step counts from the spend now, read in the same statement; capped at the column's largest
  async raiseCostCap(ticketId: string, step: number): Promise<void> {
    const cap: SQL = sql`least(${ticketCost} + ${step}, ${Runs.MAX_COST_USD})`;

    await this.db.update(tickets).set({ cost_cap_usd: cap }).where(eq(tickets.id, ticketId));
  }

  // NOTE: the copy stamped on the ticket; undefined when the ticket is gone
  async getPipeline(ticketId: string): Promise<Pipeline | undefined> {
    const [row]: Pick<TicketRow, 'pipeline'>[] = await this.db
      .select({ pipeline: tickets.pipeline })
      .from(tickets)
      .where(eq(tickets.id, ticketId));

    const pipeline: Pipeline | undefined = row?.pipeline;

    return pipeline;
  }

  // NOTE: the ticket keeps its pipeline id: only the copy is replaced
  async setPipeline(ticketId: string, pipeline: Pipeline): Promise<void> {
    await this.db.update(tickets).set({ pipeline }).where(eq(tickets.id, ticketId));
  }

  // NOTE: the encrypted token of the person who created the ticket, saved on it by email; none once they lost access
  async getCreatorToken(ticketId: string, provider: AiProvider): Promise<SealedToken | undefined> {
    const isOwner: SQL | undefined = this.whereOwner();
    const isTheirs: SQL = eq(aiCredentials.user_id, users.id);
    const conditions: SQL[] = [
      eq(tickets.id, ticketId),
      eq(users.status, 'active'),
      eq(aiCredentials.provider, provider),
    ];

    const where: SQL | undefined = and(...conditions);

    const [sealed]: (SealedToken | undefined)[] = await this.db
      .select({
        user_id: aiCredentials.user_id,
        provider: aiCredentials.provider,
        secret: aiCredentials.secret,
      })
      .from(tickets)
      .innerJoin(users, isOwner)
      .innerJoin(aiCredentials, isTheirs)
      .where(where);

    return sealed;
  }

  // NOTE: false once the run is no longer requested; a pod that asks again keeps the first time
  async markTokenGiven(runId: string): Promise<boolean> {
    const where: SQL | undefined = and(eq(runs.id, runId), eq(runs.status, 'requested'));
    const { rowCount }: QueryResult = await this.db
      .update(runs)
      .set({ token_given: this.keepFirst(runs.token_given, Date.now()) })
      .where(where);

    const isMarked: boolean = Boolean(rowCount);

    return isMarked;
  }

  // NOTE: null clears it; a token saved after the run began to use one is neither blamed nor cleared
  async savePlanProblem(
    ticketId: string,
    { provider, before, problem }: Types.PlanProblem,
  ): Promise<void> {
    const isOwner: SQL | undefined = this.whereOwner();
    const isTicket: SQL = eq(tickets.id, ticketId);
    const owner: SQLWrapper = this.db
      .select({ id: users.id })
      .from(users)
      .innerJoin(tickets, isOwner)
      .where(isTicket);

    const conditions: SQL[] = [
      inArray(aiCredentials.user_id, owner),
      eq(aiCredentials.provider, provider),
      lte(aiCredentials.created, before),
    ];

    const where: SQL | undefined = and(...conditions);
    const last_failed: number | null = problem ? Date.now() : null;

    await this.db.update(aiCredentials).set({ problem, last_failed }).where(where);
  }

  // NOTE: whose AI plan pays for a ticket: its creator's, or without sign-in the one local plan, whose email old tickets still name
  private whereOwner(): SQL | undefined {
    const isLocalUser: SQL = eq(users.id, LocalUser.ID);
    const isCreator: SQL | undefined = and(
      eq(users.email, tickets.user_id),
      ne(users.id, LocalUser.ID),
    );

    const isOwner: SQL | undefined = env.AUTH_DISABLED ? isLocalUser : isCreator;

    return isOwner;
  }

  // NOTE: open and decided, oldest first
  private async listGateRows(ticketId: string): Promise<GateRow[]> {
    const rows: GateRow[] = await this.db
      .select()
      .from(gates)
      .where(eq(gates.ticket_id, ticketId))
      .orderBy(asc(gates.created), asc(gates.id));

    return rows;
  }

  // NOTE: how the ticket read and the locked read both find `gate`, so the two cannot disagree
  private openGateIn(rows: GateRow[]): GateRow | null {
    const gate: GateRow | null = rows.find(({ status }) => status === OPEN) ?? null;

    return gate;
  }

  private async listRuns(ticketId: string): Promise<Types.Run[]> {
    const rows: Types.RunColumns[] = await this.db
      .select(runColumns)
      .from(runs)
      .where(eq(runs.ticket_id, ticketId))
      .orderBy(runs.created, runs.attempt);

    const listed: Types.Run[] = rows.map((row) => this.toRun(row));

    return listed;
  }

  // NOTE: the ticket's artifacts in the order they were attached, without their content; ties are ordered by artifact id
  async listArtifacts(ticketId: string): Promise<ArtifactSummary[]> {
    const on: SQL = eq(artifacts.id, ticketArtifacts.artifact_id);
    const where: SQL = eq(ticketArtifacts.ticket_id, ticketId);

    const rows: Types.JoinedArtifact[] = await this.db
      .select({ artifact: artifactSummaryColumns })
      .from(ticketArtifacts)
      .innerJoin(artifacts, on)
      .where(where)
      .orderBy(ticketArtifacts.created, ticketArtifacts.artifact_id);

    const attached: ArtifactSummary[] = rows.map(({ artifact }) => toArtifactSummary(artifact));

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
    const links: Types.TicketLinks = await this.listLinks(ids);
    const family: Types.TicketFamily = await this.listFamily(rows);
    const data: Types.TicketSummary[] = rows.map((row) =>
      this.toSummary(row, pulls, links, family),
    );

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
    const { key, status, station, risk, tag }: Types.TicketFilters = filters;
    const { user_id, project_id, organization }: Types.TicketFilters = filters;
    const conditions: SQL[] = [];

    if (key !== undefined) conditions.push(eq(tickets.key, key));
    if (status !== undefined) conditions.push(eq(tickets.status, status));
    if (station !== undefined) conditions.push(eq(tickets.station, station));
    if (risk !== undefined) conditions.push(eq(tickets.risk_level, risk));
    if (tag !== undefined) conditions.push(arrayContains(tickets.tags, [tag]));
    if (user_id !== undefined) conditions.push(eq(tickets.user_id, user_id));
    if (project_id !== undefined) conditions.push(eq(tickets.project_id, project_id));
    if (organization !== undefined)
      conditions.push(eq(tickets.organization, toLogin(organization)));

    const where: SQL | undefined = and(...conditions);

    return where;
  }

  // NOTE: the tickets saved before they had an organization, or by an older pod since, get the default one; returns how many
  async fillOrganization(organization: string): Promise<number> {
    const filled: Types.FilledTicket[] = await this.db
      .update(tickets)
      .set({ organization })
      .where(isNull(tickets.organization))
      .returning({ id: tickets.id });

    return filled.length;
  }

  async hasParts(ticketId: string): Promise<boolean> {
    const where: SQL | undefined = isPartOf([ticketId]);
    const rows: Pick<TicketRow, 'id'>[] = await this.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(where)
      .limit(1);

    const hasParts: boolean = !isEmpty(rows);

    return hasParts;
  }

  // NOTE: the other tasks of the same epic that wait for this one, none when it has no epic. Before the delete, as
  // it takes the links away. `modified` stays, as the sweeps key on it
  async markStartByHand(ticketId: string): Promise<void> {
    const epicOf: SQLWrapper = this.db
      .select({ id: tickets.parent_id })
      .from(tickets)
      .where(eq(tickets.id, ticketId));

    const waiting: SQLWrapper = this.db
      .select({ id: ticketWaits.ticket_id })
      .from(ticketWaits)
      .where(eq(ticketWaits.waits_for_id, ticketId));

    await this.db
      .update(tickets)
      .set({ start_by_hand: true })
      .where(and(inArray(tickets.parent_id, epicOf), inArray(tickets.id, waiting)));
  }

  // NOTE: its runs stay, with ticket_id null (see finishRuns)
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

    await this.db.update(runs).set({ output, modified }).where(eq(runs.id, runId));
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
    // NOTE: one read for both, so `gate` and `gates` cannot disagree
    const gateRows: GateRow[] = await this.listGateRows(row.id);
    const gate: GateRow | null = this.openGateIn(gateRows);
    const pulls: PullRequestRow[] = await this.listPullRequests(row.id);
    const attached: ArtifactSummary[] = await this.listArtifacts(row.id);
    const links: Types.TicketLinks = await this.listLinks([row.id]);
    const cost_usd: number = await this.getCost(row.id);
    const costed: Types.CostedTicket = { ticket: row, gate, cost_usd };
    const family: Types.TicketFamily = await this.listFamily([costed]);
    const ticket: Types.Ticket = this.toTicket(
      costed,
      runs,
      gateRows,
      pulls,
      attached,
      links,
      family,
    );

    return ticket;
  }

  // NOTE: at most two queries for any number of tickets, and none when none is a task or at its plan gate
  private async listFamily(rows: Types.TicketWithGate[]): Promise<Types.TicketFamily> {
    const parentIds: string[] = rows
      .map(({ ticket }) => ticket.parent_id)
      .filter((id) => id !== null);

    const planned: string[] = rows
      .filter(({ gate }) => this.isPlanGate(gate))
      .map(({ ticket }) => ticket.id);

    const parents: Types.ParentRow[] = await this.listParentRows(parentIds);
    const proposed: Types.ProposedRow[] = await this.listProposedRows(planned);
    const family: Types.TicketFamily = { parents, proposed };

    return family;
  }

  private isPlanGate(gate: GateRow | null): boolean {
    const isPlanGate: boolean = gate?.kind === 'plan_approval';

    return isPlanGate;
  }

  // NOTE: every task of these epics in one query, by number; the service makes `parts` and `parts_progress` of them
  async listParts(epicIds: string[]): Promise<Types.PartRow[]> {
    if (isEmpty(epicIds)) return [];

    const { id, key, title, status, station }: typeof tickets = tickets;
    const { repositories, parent_id, part_number, start_by_hand }: typeof tickets = tickets;
    const on: SQL = eq(epics.id, parent_id);
    const where: SQL | undefined = isPartOf(epicIds);

    const rows: unknown[] = await this.db
      .select({
        number: part_number,
        id,
        key,
        title,
        status,
        station,
        repositories,
        start_by_hand,
        epic_id: epics.id,
        parts_paused: epics.parts_paused,
        cost_usd: ticketCost,
        waits: partWaits,
      })
      .from(tickets)
      .innerJoin(epics, on)
      .where(where)
      .orderBy(asc(part_number), asc(id));

    const parts: Types.PartRow[] = Types.partRowsSchema.parse(rows);

    return parts;
  }

  private async listParentRows(parentIds: string[]): Promise<Types.ParentRow[]> {
    if (isEmpty(parentIds)) return [];

    const { id, key, title, status }: typeof tickets = tickets;

    const rows: Types.ParentRow[] = await this.db
      .select({ id, key, title, status, parts_total: partsTotal })
      .from(tickets)
      .where(inArray(id, parentIds));

    return rows;
  }

  // NOTE: of the latest succeeded plan run, with parts or without, so an older plan's never show
  async listProposedRows(ticketIds: string[]): Promise<Types.ProposedRow[]> {
    if (isEmpty(ticketIds)) return [];

    const conditions: SQL[] = [
      inArray(runs.ticket_id, ticketIds),
      eq(runs.station, 'plan'),
      eq(runs.status, 'succeeded'),
    ];

    const where: SQL | undefined = and(...conditions);
    const parts: SQL<unknown> = sql<unknown>`${runs.output}->'result'->'parts'`;

    const rows: Types.ProposedRow[] = await this.db
      .selectDistinctOn([runs.ticket_id], { ticket_id: runs.ticket_id, parts })
      .from(runs)
      .where(where)
      .orderBy(runs.ticket_id, desc(runs.created), desc(runs.attempt));

    return rows;
  }

  // NOTE: two queries for any number of tickets, one per direction
  private async listLinks(ticketIds: string[]): Promise<Types.TicketLinks> {
    if (isEmpty(ticketIds)) return { waits_for: [], waited_for_by: [] };

    const waits_for: Types.LinkRow[] = await this.listLinked(
      ticketWaits.ticket_id,
      ticketWaits.waits_for_id,
      ticketIds,
    );

    const waited_for_by: Types.LinkRow[] = await this.listLinked(
      ticketWaits.waits_for_id,
      ticketWaits.ticket_id,
      ticketIds,
    );

    return { waits_for, waited_for_by };
  }

  // NOTE: the tickets in the column `to` of the links that have one of the ids in the column `from`
  private async listLinked(
    from: typeof ticketWaits.ticket_id | typeof ticketWaits.waits_for_id,
    to: PgColumn,
    ticketIds: string[],
  ): Promise<Types.LinkRow[]> {
    const on: SQL = eq(tickets.id, to);
    const where: SQL = inArray(from, ticketIds);

    const rows: Types.LinkRow[] = await this.db
      .select({ ticket_id: from, linked: artifactTicketColumns })
      .from(ticketWaits)
      .innerJoin(tickets, on)
      .where(where);

    return rows;
  }

  async listWaitsFor(ticketId: string): Promise<Types.LinkedTicket[]> {
    const rows: Types.LinkRow[] = await this.listLinked(
      ticketWaits.ticket_id,
      ticketWaits.waits_for_id,
      [ticketId],
    );

    const waitsFor: Types.LinkedTicket[] = this.linkedOf(ticketId, rows);

    return waitsFor;
  }

  // NOTE: by key, in either case, or by id; one that does not exist is left out, and one named twice is there once
  async findLinked(refs: string[]): Promise<Types.LinkedTicket[]> {
    const names: string[] = refs.map((ref) => ref.toUpperCase());
    const keys: string[] = names.filter((name) => Types.TICKET_KEY.test(name));
    const ids: string[] = names.filter((name) => !Types.TICKET_KEY.test(name));
    const where: SQL | undefined = or(inArray(tickets.key, keys), inArray(tickets.id, ids));

    const rows: Types.ArtifactTicketRow[] = await this.db
      .select(artifactTicketColumns)
      .from(tickets)
      .where(where);

    const found: Types.LinkedTicket[] = this.toLinked(rows);

    return found;
  }

  // NOTE: the ticket then waits for these alone
  async replaceWaits(ticketId: string, waitsForIds: string[], user_id: string): Promise<void> {
    const created: number = Date.now();
    const rows: TicketWaitRow[] = waitsForIds.map((waits_for_id) => ({
      ticket_id: ticketId,
      waits_for_id,
      user_id,
      created,
    }));

    await this.db.delete(ticketWaits).where(eq(ticketWaits.ticket_id, ticketId));

    if (!isEmpty(rows)) await this.db.insert(ticketWaits).values(rows);
  }

  private toLinked(rows: Types.ArtifactTicketRow[]): Types.LinkedTicket[] {
    const linked: Types.LinkedTicket[] = rows
      .map((row) => Types.linkedTicketSchema.parse(row))
      .toSorted(byKey);

    return linked;
  }

  // NOTE: `rows` may hold other tickets' links too, as the list reads them all at once
  private linkedOf(ticketId: string, rows: Types.LinkRow[]): Types.LinkedTicket[] {
    const own: Types.ArtifactTicketRow[] = rows
      .filter(({ ticket_id }) => ticket_id === ticketId)
      .map((row) => row.linked);

    const linked: Types.LinkedTicket[] = this.toLinked(own);

    return linked;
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

  // NOTE: every artifact to every ticket; `created` goes up by 1 ms each, as listArtifacts orders by it
  async attachArtifacts(
    ticketIds: string[],
    artifactIds: string[],
    user_id: string,
  ): Promise<void> {
    const now: number = Date.now();
    const rows: TicketArtifactRow[] = ticketIds.flatMap((ticket_id) =>
      artifactIds.map((artifact_id, index) => ({
        ticket_id,
        artifact_id,
        user_id,
        created: now + index,
      })),
    );

    if (!isEmpty(rows)) await this.db.insert(ticketArtifacts).values(rows);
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

  // NOTE: with the ticket's key, so its cost still names the ticket after the ticket is deleted
  async createRun(
    ticketId: string,
    ticketKey: string,
    station: Types.RunStation,
    attempt: number,
    payer?: Types.StationPayer,
  ): Promise<Types.Run> {
    const created: number = Date.now();

    const [row]: Types.RunColumns[] = await this.db
      .insert(runs)
      .values({
        id: randomUUID(),
        ticket_id: ticketId,
        ticket_key: ticketKey,
        station,
        status: 'requested',
        attempt,
        created,
        modified: created,
        ...payer,
      })
      .returning(runColumns);

    const run: Types.Run = this.toRun(row);

    return run;
  }

  async updateRun(runId: string, report: Types.RunReport, modified: number): Promise<Types.Run> {
    const { job_name, ...data }: Types.RunReport = report;

    const [row]: (Types.RunColumns | undefined)[] = await this.db
      .update(runs)
      .set({ ...data, job_name: this.keepFirst(runs.job_name, job_name), modified })
      .where(and(eq(runs.id, runId), inArray(runs.status, [...Types.OPEN_RUN_STATUSES])))
      .returning(runColumns);

    // NOTE: callers move only open runs under the ticket's lock
    if (!row) throw new Error(`Run '${runId}' is not open`);

    const run: Types.Run = this.toRun(row);

    return run;
  }

  // NOTE: an ignored report fills only empty fields and never the times, so its cost's month stays
  async fillRun(runId: string, fields: Types.LateFields): Promise<Types.Run> {
    const { job_name, paid_by, model, input_tokens, output_tokens }: Types.LateFields = fields;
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
      ...(paid_by && { paid_by }),
    };

    const [row]: Types.RunColumns[] = await this.db
      .update(runs)
      .set(values)
      .where(eq(runs.id, runId))
      .returning(runColumns);

    const run: Types.Run = this.toRun(row);

    return run;
  }

  // NOTE: GET /v1/tickets/{id}/runs/{run_id}: one of the ticket's runs, with its output and reason
  async getStoredRun(ticketId: string, runId: string): Promise<Types.StoredRun | undefined> {
    const [row]: (Types.RunColumns & Types.RunOutcome)[] = await this.db
      .select({ ...runColumns, output: runs.output, reason: runs.reason })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.ticket_id, ticketId)));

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

  async getRunLog(ticketId: string, runId: string): Promise<Types.RunLog | undefined> {
    const [log]: (Types.RunLog | undefined)[] = await this.db
      .select({ finished: runs.finished, has_events: runs.has_events })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.ticket_id, ticketId)));

    return log;
  }

  // NOTE: leaves modified alone: the timeout sweep keys on it
  async markHasEvents(runId: string): Promise<void> {
    await this.db.update(runs).set({ has_events: true }).where(eq(runs.id, runId));
  }

  // NOTE: an event already saved stays as it is, so a batch sent twice adds nothing
  async insertRunEvents(rows: RunEventRow[]): Promise<void> {
    await this.db
      .insert(runEvents)
      .values(rows)
      .onConflictDoNothing({ target: [runEvents.run_id, runEvents.seq] });
  }

  async listRunEvents(runId: string, after: number): Promise<Types.RunEvent[]> {
    const rows: RunEventRow[] = await this.db
      .select()
      .from(runEvents)
      .where(and(eq(runEvents.run_id, runId), gt(runEvents.seq, after)))
      .orderBy(asc(runEvents.seq));

    const listed: Types.RunEvent[] = rows.map((row) => this.toRunEvent(row));

    return listed;
  }

  // NOTE: of every run, however it ended
  async deleteRunEvents(before: number): Promise<void> {
    await this.db.delete(runEvents).where(lt(runEvents.created, before));
  }

  // NOTE: before a ticket is deleted: its runs stay for their cost, so each gets an end and loses its documents
  async finishRuns(ticketId: string): Promise<void> {
    const now: number = Date.now();
    const isOpen: SQL = inArray(runs.status, [...Types.OPEN_RUN_STATUSES]);

    await this.db
      .update(runs)
      .set({ status: 'failed', finished: now, modified: now })
      .where(and(eq(runs.ticket_id, ticketId), isOpen));

    await this.db
      .update(runs)
      .set({ output: null, reason: null })
      .where(eq(runs.ticket_id, ticketId));
  }

  // NOTE: read apart from the run, so a locked ticket never loads the output documents of all its runs
  async getRunCreated(runId: string): Promise<number | undefined> {
    const [row]: Pick<RunRow, 'created'>[] = await this.db
      .select({ created: runs.created })
      .from(runs)
      .where(eq(runs.id, runId));

    const created: number | undefined = row?.created;

    return created;
  }

  async getRunOutcome(runId: string): Promise<Types.RunOutcome> {
    const [outcome]: Types.RunOutcome[] = await this.db
      .select({ output: runs.output, reason: runs.reason })
      .from(runs)
      .where(eq(runs.id, runId));

    return outcome;
  }

  // NOTE: only TicketsService calls it, and only with a higher level
  async updateRisk(ticketId: string, { level, reason }: Types.Risk): Promise<void> {
    await this.db
      .update(tickets)
      .set({ risk_level: level, risk_reason: reason, modified: Date.now() })
      .where(eq(tickets.id, ticketId));
  }

  // NOTE: only TicketsService calls it, with the repositories a succeeded plan run reported
  async updateRepositories(ticketId: string, repositories: string[]): Promise<void> {
    await this.db
      .update(tickets)
      .set({ repositories, modified: Date.now() })
      .where(eq(tickets.id, ticketId));
  }

  // NOTE: one an earlier run reported moves to this run, so a report never fails on unique (repository, number)
  async upsertPullRequests(
    ticketId: string,
    runId: string,
    reported: Types.ReportedPullRequest[],
  ): Promise<PullRequestRow[]> {
    const taken: PullRequestRow[] = await this.listHeldElsewhere(ticketId, reported);
    const now: number = Date.now();
    // NOTE: pending from here, as the build may have pushed: what forge read before is of an older commit
    const checks_status: ChecksStatus = 'pending';
    const rows: NewPullRequestRow[] = reported.map(({ repository, number, url }) => ({
      id: randomUUID(),
      checks_status,
      ticket_id: ticketId,
      run_id: runId,
      repository: repository.toLowerCase(),
      number,
      url,
      created: now,
      modified: now,
    }));

    await this.db
      .insert(pullRequests)
      .values(rows)
      .onConflictDoUpdate({
        target: [pullRequests.repository, pullRequests.number],
        // NOTE: an ended ticket's merge error is not the new run's; merged stays, it is GitHub's fact
        set: {
          ticket_id: ticketId,
          run_id: runId,
          url: sql`excluded.url`,
          merge_error: null,
          checks_status,
          failed_checks: null,
          approved_sha: null,
          conflicts_with: null,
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
    const repos: string[] = reported.map(({ repository }) => repository.toLowerCase());
    const numbers: number[] = reported.map(({ number }) => number);

    const joined: Types.JoinedPullRequest[] = await this.db
      .select({ pull_requests: pullRequests })
      .from(pullRequests)
      .innerJoin(tickets, eq(tickets.id, pullRequests.ticket_id))
      .where(
        and(
          inArray(pullRequests.repository, repos),
          inArray(pullRequests.number, numbers),
          ne(pullRequests.ticket_id, ticketId),
          where,
        ),
      );

    const rows: PullRequestRow[] = joined.map(({ pull_requests }) => pull_requests);

    // NOTE: the query matches every repository with every number; keep the pairs reported
    const held: PullRequestRow[] = rows.filter((row) =>
      reported.some(
        ({ repository, number }) =>
          row.repository === repository.toLowerCase() && row.number === number,
      ),
    );

    return held;
  }

  // NOTE: those of its latest succeeded build run, and those merged before it; its merge waits for them
  async listPullRequests(ticketId: string): Promise<PullRequestRow[]> {
    const rows: PullRequestRow[] = await this.listPullRequestsOf([ticketId]);

    return rows;
  }

  // NOTE: in one query, by repository then number. A fix run reports only what was unmerged, so one merged before it
  // is kept; an unmerged one it did not report was replaced, and is dropped
  private async listPullRequestsOf(ticketIds: string[]): Promise<PullRequestRow[]> {
    if (isEmpty(ticketIds)) return [];

    const builds: SQLWrapper = this.db
      .selectDistinctOn([runs.ticket_id], { id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.ticket_id, ticketIds),
          eq(runs.station, 'build'),
          eq(runs.status, 'succeeded'),
        ),
      )
      .orderBy(runs.ticket_id, desc(runs.attempt));

    const rows: PullRequestRow[] = await this.db
      .select()
      .from(pullRequests)
      .where(
        and(
          inArray(pullRequests.ticket_id, ticketIds),
          or(isNotNull(pullRequests.merged), inArray(pullRequests.run_id, builds)),
        ),
      )
      .orderBy(pullRequests.repository, pullRequests.number);

    return rows;
  }

  // NOTE: repository is matched lower-cased, as it is stored
  async getPullRequest(repository: string, number: number): Promise<PullRequestRow | undefined> {
    const [row]: PullRequestRow[] = await this.db
      .select()
      .from(pullRequests)
      .where(
        and(eq(pullRequests.repository, repository.toLowerCase()), eq(pullRequests.number, number)),
      );

    return row;
  }

  // NOTE: also clears the merge_error a failed merge left, and its conflict; keeps when it was first seen merged
  async setMerged(pullRequestId: string): Promise<void> {
    const now: number = Date.now();
    const merged: SQL = sql`coalesce(${pullRequests.merged}, ${now})`;

    await this.db
      .update(pullRequests)
      .set({ merged, merge_error: null, conflicts_with: null, modified: now })
      .where(eq(pullRequests.id, pullRequestId));
  }

  async setMergeError(pullRequestId: string, mergeError: string): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({ merge_error: mergeError, modified: Date.now() })
      .where(eq(pullRequests.id, pullRequestId));
  }

  // NOTE: with why forge starts no run for it; without one the merge_error stays as it is
  async setConflict(pullRequestId: string, base: string, mergeError?: string): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({
        conflicts_with: base,
        modified: Date.now(),
        ...(mergeError && { merge_error: mergeError }),
      })
      .where(eq(pullRequests.id, pullRequestId));
  }

  // NOTE: with clearError also the merge_error, for one that was about the conflict
  async clearConflict(pullRequestId: string, clearError: boolean): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({
        conflicts_with: null,
        modified: Date.now(),
        ...(clearError && { merge_error: null }),
      })
      .where(eq(pullRequests.id, pullRequestId));
  }

  // NOTE: with why a merge was refused over them; without one it clears the last, which was of older checks
  async setChecks(
    pullRequestId: string,
    { status, failed }: Types.Checks,
    mergeError: string | null = null,
  ): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({
        checks_status: status,
        failed_checks: failed,
        merge_error: mergeError,
        modified: Date.now(),
      })
      .where(eq(pullRequests.id, pullRequestId));
  }

  // NOTE: once a new build run is requested nothing waits for the old commit's checks; failed ones stay, as the run fixes them
  async clearPendingChecks(ticketId: string): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({ checks_status: null })
      .where(and(eq(pullRequests.ticket_id, ticketId), eq(pullRequests.checks_status, 'pending')));
  }

  async setApproved(pullRequestId: string, sha: string): Promise<void> {
    await this.db
      .update(pullRequests)
      .set({ approved_sha: sha, modified: Date.now() })
      .where(eq(pullRequests.id, pullRequestId));
  }

  // NOTE: a person who decides in forge decides about the pull requests as they are now: all, or only those given
  async clearApproved(ticketId: string, pullRequestIds?: string[]): Promise<void> {
    const conditions: SQL[] = [
      eq(pullRequests.ticket_id, ticketId),
      isNotNull(pullRequests.approved_sha),
    ];

    if (pullRequestIds !== undefined) conditions.push(inArray(pullRequests.id, pullRequestIds));

    await this.db
      .update(pullRequests)
      .set({ approved_sha: null })
      .where(and(...conditions));
  }

  async setChecksRounds(ticketId: string, rounds: number): Promise<void> {
    await this.db.update(tickets).set({ checks_rounds: rounds }).where(eq(tickets.id, ticketId));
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
    const { status, comment, pull_requests }: Types.DecideGateInput = input;
    const decided: number = Date.now();

    const [row]: GateRow[] = await this.db
      .update(gates)
      .set({ status, decided_by: decidedBy, decided, comment, pull_requests, modified: decided })
      .where(and(eq(gates.id, gateId), eq(gates.status, 'open')))
      .returning();

    const gate: Types.Gate | undefined = row ? this.toGate(row) : undefined;

    return gate;
  }

  // NOTE: of every ticket; ponytail: no limit, like listMergeable
  async listOpenCodeReviews(): Promise<Types.Gate[]> {
    const rows: GateRow[] = await this.db
      .select()
      .from(gates)
      .where(and(eq(gates.kind, 'code_review'), eq(gates.status, 'open')))
      .orderBy(asc(gates.created));

    const open: Types.Gate[] = rows.map((row) => this.toGate(row));

    return open;
  }

  // NOTE: a ticket's gates of one kind, of every status unless told, oldest first
  async listGates(
    ticketId: string,
    kind: Types.GateKind,
    status?: Types.GateStatus,
  ): Promise<Types.Gate[]> {
    const conditions: SQL[] = [eq(gates.ticket_id, ticketId), eq(gates.kind, kind)];

    if (status !== undefined) conditions.push(eq(gates.status, status));

    const rows: GateRow[] = await this.db
      .select()
      .from(gates)
      .where(and(...conditions))
      .orderBy(asc(gates.created));

    const listed: Types.Gate[] = rows.map((row) => this.toGate(row));

    return listed;
  }

  // NOTE: every one, or only those sent or not sent yet, the oldest first
  async listPlanComments(
    ticketId: string,
    { sent }: Types.PlanCommentFilters,
  ): Promise<Types.StoredPlanComment[]> {
    const conditions: SQL[] = [eq(planComments.ticket_id, ticketId)];

    if (sent !== undefined) {
      const bySent: SQL = sent ? isNotNull(planComments.sent) : isNull(planComments.sent);

      conditions.push(bySent);
    }

    const where: SQL | undefined = and(...conditions);
    const byCreated: SQL = asc(planComments.created);
    const byId: SQL = asc(planComments.id);

    const rows: PlanCommentRow[] = await this.db
      .select()
      .from(planComments)
      .where(where)
      .orderBy(byCreated, byId);

    const listed: Types.StoredPlanComment[] = rows.map((row) => this.toPlanComment(row));

    return listed;
  }

  // NOTE: undefined when the ticket has no comment with the id
  async getPlanComment(
    ticketId: string,
    commentId: string,
  ): Promise<Types.StoredPlanComment | undefined> {
    const where: SQL | undefined = and(
      eq(planComments.id, commentId),
      eq(planComments.ticket_id, ticketId),
    );

    const [row]: PlanCommentRow[] = await this.db.select().from(planComments).where(where);
    const comment: Types.StoredPlanComment | undefined = row ? this.toPlanComment(row) : undefined;

    return comment;
  }

  async countUnsentComments(ticketId: string): Promise<number> {
    const where: SQL | undefined = this.whereUnsent(ticketId);
    const count: number = await this.db.$count(planComments, where);

    return count;
  }

  async createPlanComment({
    version,
    ...fields
  }: Types.NewPlanComment): Promise<Types.StoredPlanComment> {
    const id: string = randomUUID();
    const plan_version: number = Date.parse(version);
    const created: number = Date.now();

    const [row]: PlanCommentRow[] = await this.db
      .insert(planComments)
      .values({ ...fields, id, plan_version, created, modified: created })
      .returning();

    const comment: Types.StoredPlanComment = this.toPlanComment(row);

    return comment;
  }

  // NOTE: undefined unless the person wrote it and it is not sent, checked by the same statement that writes
  async updatePlanComment(
    own: Types.OwnPlanComment,
    body: string,
  ): Promise<Types.StoredPlanComment | undefined> {
    const where: SQL | undefined = this.whereOwnUnsent(own);
    const modified: number = Date.now();

    const [row]: PlanCommentRow[] = await this.db
      .update(planComments)
      .set({ body, modified })
      .where(where)
      .returning();

    const comment: Types.StoredPlanComment | undefined = row ? this.toPlanComment(row) : undefined;

    return comment;
  }

  // NOTE: false unless the person wrote it and it is not sent, as in updatePlanComment
  async deletePlanComment(own: Types.OwnPlanComment): Promise<boolean> {
    const where: SQL | undefined = this.whereOwnUnsent(own);
    const { rowCount }: QueryResult = await this.db.delete(planComments).where(where);
    const isDeleted: boolean = Boolean(rowCount);

    return isDeleted;
  }

  // NOTE: every unsent comment of the ticket goes with the decision; the caller holds the ticket's lock
  async sendPlanComments(ticketId: string, gateId: string): Promise<void> {
    const where: SQL | undefined = this.whereUnsent(ticketId);
    const sent: number = Date.now();

    await this.db
      .update(planComments)
      .set({ sent, sent_gate_id: gateId, modified: sent })
      .where(where);
  }

  private whereUnsent(ticketId: string): SQL | undefined {
    const where: SQL | undefined = and(
      eq(planComments.ticket_id, ticketId),
      isNull(planComments.sent),
    );

    return where;
  }

  private whereOwnUnsent({ id, ticket_id, user_id }: Types.OwnPlanComment): SQL | undefined {
    const where: SQL | undefined = and(
      eq(planComments.id, id),
      eq(planComments.ticket_id, ticket_id),
      eq(planComments.user_id, user_id),
      isNull(planComments.sent),
    );

    return where;
  }

  // NOTE: runs of a cancelled or waiting ticket, or of a station it left, cannot move it; done stays in
  async listOverdueRuns({
    requested,
    requestedOnPlan,
    running,
    posting,
  }: Types.Cutoffs): Promise<Types.OverdueRun[]> {
    const isRequested: SQL = eq(runs.status, 'requested');
    const isRunning: SQL = eq(runs.status, 'running');
    const conditions: (SQL | undefined)[] = [
      and(isRequested, eq(runs.paid_by, 'plan'), lt(runs.created, requestedOnPlan)),
      and(isRunning, lt(runs.modified, running)),
      and(isRunning, eq(runs.station, 'deploy'), lt(runs.modified, posting)),
    ];

    // NOTE: held requested runs are left out in SQL, so they never fill SWEEP_LIMIT
    if (requested !== undefined) {
      conditions.push(and(isRequested, lt(runs.created, requested)));
    }

    const overdue: Types.OverdueRun[] = await this.db
      .select({ id: runs.id, ticket_id: tickets.id })
      .from(runs)
      .innerJoin(tickets, eq(tickets.id, runs.ticket_id))
      .where(
        and(
          // NOTE: a done ticket's run, still open when it was merged, times out too; the ticket stays done
          or(
            and(eq(tickets.status, 'in_progress'), eq(tickets.station, runs.station)),
            eq(tickets.status, 'done'),
          ),
          or(...conditions),
        ),
      )
      .limit(Runs.SWEEP_LIMIT);

    return overdue;
  }

  // NOTE: every requested run of a ticket, the oldest first, also one of deploy, which no agent runs
  async listRequestedRuns(): Promise<Types.WaitingRun[]> {
    const rows: Types.WaitingRow[] = await this.db
      .select({
        run: runColumns,
        ticket: {
          id: tickets.id,
          key: tickets.key,
          repositories: tickets.repositories,
          organization: tickets.organization,
        },
      })
      .from(runs)
      .innerJoin(tickets, eq(tickets.id, runs.ticket_id))
      .where(eq(runs.status, 'requested'))
      .orderBy(asc(runs.created), asc(runs.id));

    const waiting: Types.WaitingRun[] = rows.map((row) => this.toWaitingRun(row));

    return waiting;
  }

  // NOTE: those of `ids` that did not end; one forge does not know is not among them
  async listOpenRunIds(ids: string[]): Promise<string[]> {
    const isOpen: SQL = inArray(runs.status, [...Types.OPEN_RUN_STATUSES]);
    const where: SQL | undefined = and(inArray(runs.id, ids), isOpen);
    const rows: Pick<RunRow, 'id'>[] = await this.db
      .select({ id: runs.id })
      .from(runs)
      .where(where);

    const open: string[] = rows.map(({ id }) => id);

    return open;
  }

  // NOTE: TicketsService.isMergePending defines merge-pending too; change both together
  async listMergePending(modifiedBefore: number): Promise<string[]> {
    const ids: string[] = await this.listIdle('review', modifiedBefore);

    return ids;
  }

  // NOTE: TicketsService.isChecksPending defines it too; change both together
  async listChecksPending(modifiedBefore: number): Promise<string[]> {
    const ids: string[] = await this.listIdle('build', modifiedBefore);

    return ids;
  }

  // NOTE: with a pull request left to merge, wherever TicketsService.onMerged takes a merge; change both together.
  // ponytail: no limit, and one GitHub read a sweep for each pull request; send ETags (a 304 is free) if the App's
  // hourly limit gets near
  async listMergeable(): Promise<string[]> {
    const unmerged: SQLWrapper = this.db
      .select({ id: pullRequests.id })
      .from(pullRequests)
      .where(and(eq(pullRequests.ticket_id, tickets.id), isNull(pullRequests.merged)));

    const rows: Pick<TicketRow, 'id'>[] = await this.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(
        and(
          inArray(tickets.status, ['in_progress', 'waiting']),
          inArray(tickets.station, ['build', 'review']),
          exists(unmerged),
        ),
      );

    const ids: string[] = rows.map(({ id }) => id);

    return ids;
  }

  // NOTE: in progress at the station with no open run: forge itself has the next step
  private async listIdle(station: Types.AgentStation, modifiedBefore: number): Promise<string[]> {
    const conditions: (SQL | undefined)[] = [
      this.whereIdle(station),
      lt(tickets.modified, modifiedBefore),
    ];

    const where: SQL | undefined = and(...conditions);

    const rows: Pick<TicketRow, 'id'>[] = await this.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(where)
      .orderBy(asc(tickets.modified))
      .limit(Runs.SWEEP_LIMIT);

    const ids: string[] = rows.map(({ id }) => id);

    return ids;
  }

  private whereIdle(station: Types.AgentStation): SQL | undefined {
    const openRun: SQLWrapper = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(eq(runs.ticket_id, tickets.id), inArray(runs.status, [...Types.OPEN_RUN_STATUSES])),
      );

    const conditions: SQL[] = [
      eq(tickets.status, 'in_progress'),
      eq(tickets.station, station),
      notExists(openRun),
    ];

    const where: SQL | undefined = and(...conditions);

    return where;
  }

  // NOTE: split epics whose tasks have not all ended; no limit, as a waiting epic is never touched and would block others
  async listOpenParents(): Promise<string[]> {
    const parents: SQLWrapper = this.db
      .select({ id: tickets.parent_id })
      .from(tickets)
      .where(isNotNull(tickets.parent_id));

    const conditions: (SQL | undefined)[] = [this.whereIdle('plan'), inArray(tickets.id, parents)];
    const where: SQL | undefined = and(...conditions);

    const rows: Pick<TicketRow, 'id'>[] = await this.db
      .select({ id: tickets.id })
      .from(tickets)
      .where(where)
      .orderBy(asc(tickets.modified));

    const ids: string[] = rows.map(({ id }) => id);

    return ids;
  }

  // NOTE: marks the ticket as just moved, so the merge sweep of other replicas skips it
  async touch(ticketId: string): Promise<void> {
    await this.db.update(tickets).set({ modified: Date.now() }).where(eq(tickets.id, ticketId));
  }

  private toRun(row: Types.RunColumns): Types.Run {
    const { job_name, started, finished, token_given, created, modified }: Types.RunColumns = row;
    const summary: Types.RunSummary = this.toRunSummary(row);
    const { id, station, status, attempt, cost_usd, paid_by, fallback_reason } = summary;
    const usage: Types.RunUsageRecord = this.toUsage(row);
    const usageFields: string[] = Object.keys(usage);
    const hasUsage: boolean = !isEmpty(usageFields);
    const run: Types.Run = {
      id,
      station,
      status,
      attempt,
      ...(cost_usd !== undefined && { cost_usd }),
      ...(paid_by && { paid_by }),
      ...(fallback_reason && { fallback_reason }),
      ...(job_name && { job_name }),
      ...(hasUsage && { usage }),
      ...(started !== null && { started }),
      ...(finished !== null && { finished }),
      ...(token_given !== null && { token_given }),
      created,
      modified,
    };

    return run;
  }

  private toWaitingRun({ run, ticket }: Types.WaitingRow): Types.WaitingRun {
    const { organization }: Types.WaitingRow['ticket'] = ticket;
    const waiting: Types.WaitingRun = {
      run: this.toRun(run),
      // NOTE: a row an older pod wrote has none until forge's next start fills it
      ticket: { ...ticket, organization: organization ?? toLogin(env.GITHUB_ORG) },
    };

    return waiting;
  }

  private toRunEvent({ seq, created, type, text }: RunEventRow): Types.RunEvent {
    const event: Types.RunEvent = { seq, time: new Date(created).toISOString(), type, text };

    return event;
  }

  // NOTE: the report's names for the run's usage columns, each left out when it is null
  private toUsage(row: Types.RunColumns): Types.RunUsageRecord {
    const { model, input_tokens, output_tokens, reasoning_tokens }: Types.RunColumns = row;
    const { cache_read_tokens, cache_write_tokens, cost_usd }: Types.RunColumns = row;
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
  private toRunSummary({
    id,
    station,
    status,
    attempt,
    cost_usd,
    paid_by,
    fallback_reason,
    created,
    started,
    finished,
  }: Types.RunColumns | Types.Run): Types.RunSummary {
    const summary: Types.RunSummary = Types.runSummarySchema.parse({
      id,
      station,
      status,
      attempt,
      ...(this.hasCost(cost_usd) && { cost_usd }),
      ...(paid_by && { paid_by }),
      ...(fallback_reason && { fallback_reason }),
      created: new Date(created).toISOString(),
      ...(started && { started: new Date(started).toISOString() }),
      ...(finished && { finished: new Date(finished).toISOString() }),
    });

    return summary;
  }

  private hasCost(cost_usd?: number | null): cost_usd is number {
    const hasCost: boolean = cost_usd !== null && cost_usd !== undefined;

    return hasCost;
  }

  private toGate(row: GateRow): Types.Gate {
    const { decided_by, decided, comment, pull_requests, created, modified, ...rest }: GateRow =
      row;

    const gate: Types.Gate = Types.gateSchema.parse({
      ...rest,
      ...(decided_by && { decided_by }),
      ...(decided && { decided: new Date(decided).toISOString() }),
      ...(comment && { comment }),
      ...(pull_requests && { pull_requests }),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return gate;
  }

  private toPlanComment(row: PlanCommentRow): Types.StoredPlanComment {
    const { plan_version, section, anchor, sent, sent_gate_id, ...rest }: PlanCommentRow = row;

    const comment: Types.StoredPlanComment = Types.storedPlanCommentSchema.parse({
      ...rest,
      version: new Date(plan_version).toISOString(),
      ...(section && { section }),
      ...(anchor && { anchor }),
      ...(sent && { sent: new Date(sent).toISOString() }),
      ...(sent_gate_id && { gate_id: sent_gate_id }),
      created: new Date(rest.created).toISOString(),
      modified: new Date(rest.modified).toISOString(),
    });

    return comment;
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
    gateRows: GateRow[],
    pulls: PullRequestRow[],
    attached: ArtifactSummary[],
    links: Types.TicketLinks,
    family: Types.TicketFamily,
  ): Types.Ticket {
    const summaries: Types.RunSummary[] = runs.map((run) => this.toRunSummary(run));
    const summary: Types.TicketSummary = this.toSummary(row, pulls, links, family);

    const ticket: Types.Ticket = Types.ticketSchema.parse({
      ...summary,
      runs: summaries,
      gates: gateRows.map((gateRow) => this.toGate(gateRow)),
      artifacts: attached,
    });

    return ticket;
  }

  // NOTE: `pulls`, `links` and `family` may hold those of other tickets too, as the list reads them all at once
  private toSummary(
    row: Types.CostedTicket,
    pulls: PullRequestRow[],
    links: Types.TicketLinks,
    family: Types.TicketFamily,
  ): Types.TicketSummary {
    const ticketId: string = row.ticket.id;
    const own: PullRequestRow[] = pulls.filter(({ ticket_id }) => ticket_id === ticketId);
    const pull_requests: Types.TicketPullRequest[] = own.map((pull) =>
      this.toTicketPullRequest(pull),
    );
    const summary: Types.TicketSummary = {
      ...this.toFields(row),
      pull_requests,
      waits_for: this.linkedOf(ticketId, links.waits_for),
      waited_for_by: this.linkedOf(ticketId, links.waited_for_by),
      ...this.toTaskFields(row, family.parents),
      ...this.toProposedFields(row, family.proposed),
      cost_usd: row.cost_usd,
    };

    return summary;
  }

  // NOTE: a task whose epic was deleted has none here, so it answers as an ordinary ticket
  private toTaskFields(
    { ticket }: Types.CostedTicket,
    parents: Types.ParentRow[],
  ): Types.FamilyFields {
    const { parent_id, part_number, start_by_hand }: Types.TicketColumns = ticket;
    const row: Types.ParentRow | undefined = parents.find(({ id }) => id === parent_id);

    // NOTE: no total when the epic's tasks were deleted between the reads of a page
    if (!row || row.parts_total === null || part_number === null) return {};

    const parent: Types.TicketParent = Types.ticketParentSchema.parse(row);

    return { parent, part_number, ...(start_by_hand && { start_by_hand }) };
  }

  // NOTE: a stored value that does not fit shows nothing, so it never breaks the read
  private toProposedFields(
    { ticket }: Types.CostedTicket,
    rows: Types.ProposedRow[],
  ): Types.FamilyFields {
    const row: Types.ProposedRow | undefined = rows.find(
      ({ ticket_id }) => ticket_id === ticket.id,
    );

    const parsed: ZodSafeParseResult<Types.StoredParts> = Types.storedPartsSchema.safeParse(
      row?.parts,
    );

    if (!parsed.success) return {};

    const proposed_parts: Types.ProposedPart[] = parsed.data.map((part, index) => ({
      number: index + 1,
      ...part,
    }));

    return { proposed_parts };
  }

  private toTicketPullRequest({
    repository,
    number,
    url,
    merged,
    merge_error,
    conflicts_with,
    checks_status,
    failed_checks,
  }: PullRequestRow): Types.TicketPullRequest {
    const pull: Types.TicketPullRequest = Types.ticketPullRequestSchema.parse({
      repository,
      number,
      url,
      ...(merged && { merged: new Date(merged).toISOString() }),
      ...(merge_error && { merge_error }),
      ...(conflicts_with && { conflicts_with }),
      ...(checks_status && { checks: { status: checks_status, failed: failed_checks ?? [] } }),
    });

    return pull;
  }

  // NOTE: the columns of an epic and its tasks, which the API shows only on those
  private dropFamily({
    parent_id: _parentId,
    part_number: _partNumber,
    start_by_hand: _startByHand,
    parts_paused: _partsPaused,
    ...own
  }: Types.TicketColumns): Types.OwnTicketColumns {
    return own;
  }

  private toFields({ ticket, gate }: Types.TicketWithGate): Types.TicketFields {
    const {
      pipeline_version: _version,
      pipeline_config: _config,
      pipeline_id: _id,
      // NOTE: the budget's own, never on the API's ticket
      cost_cap_usd: _cap,
      checks_rounds: _rounds,
      organization,
      risk_reason,
      project_id,
      risk_level,
      priority,
      modified,
      created,
      ...rest
    }: Types.OwnTicketColumns = this.dropFamily(ticket);

    const openGate: Types.OpenGate | undefined = this.toOpenGate(gate);
    const pipeline: Types.TicketPipeline = this.toPipelineRef(ticket);

    const fields: Types.TicketFields = Types.ticketFieldsSchema.parse({
      ...rest,
      // NOTE: a row an older pod wrote has none until forge's next start fills it
      organization: organization ?? toLogin(env.GITHUB_ORG),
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
