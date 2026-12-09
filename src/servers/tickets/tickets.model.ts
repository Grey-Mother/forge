import {
  AgentStation,
  CreateTicketInput,
  GateKind,
  GateStatus,
  RunReport,
  StationRecord,
  Ticket,
  TicketFilters,
  TicketSummary,
  stationRecordSchema,
  ticketSchema,
  ticketSummarySchema,
} from './tickets.types';
import {
  gates,
  stations,
  tickets,
  ticketsKeySeq,
} from '../../integrations/postgres/postgres.definitions';
import { GateRow, StationRow, TicketRow } from '../../integrations/postgres/postgres.types';
import { and, arrayContains, asc, desc, eq, lt, or, SQL, sql } from 'drizzle-orm';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { Postgres } from '../../integrations/postgres';
import { NotFoundError } from '../../helpers/errors';
import { PgColumn } from 'drizzle-orm/pg-core';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';

export type TicketState = Pick<Ticket, 'status' | 'station'>;

export type OverdueRun = Pick<StationRow, 'id' | 'ticket_id'>;
export type RunTimes = Pick<StationRow, 'status' | 'created' | 'modified'>;
type RunColumns = Pick<StationRow, 'id' | 'name' | 'status' | 'attempt'>;

// How getById locks the ticket row: not at all, waiting for the lock, or skipping a locked row.
export type TicketLock = 'none' | 'wait' | 'skip_locked';

// The station columns a Ticket carries; `output` is read only where it is needed.
const runColumns = {
  id: stations.id,
  name: stations.name,
  status: stations.status,
  attempt: stations.attempt,
};

export class TicketsModel {
  // Bound lock waits inside a transaction, so a stuck lock fails a request instead of hanging it.
  private readonly LOCK_TIMEOUT_MS: number = 5_000;

  constructor(private readonly db: Postgres) {}

  /**
   * Runs `work` in one transaction, with a model bound to it. Everything `work` writes commits
   * together or not at all. A lock wait over LOCK_TIMEOUT_MS throws and rolls it back; the pool's
   * statement_timeout bounds every statement.
   */
  async transaction<T>(work: (model: TicketsModel) => Promise<T>): Promise<T> {
    const result: T = await this.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${this.LOCK_TIMEOUT_MS}`));

      return work(new TicketsModel(tx));
    });

    return result;
  }

  /**
   * Saves a submitted ticket as ready at intake. The key number is taken from the sequence inside
   * the insert itself, so a failed insert saves nothing and only leaves a gap in the numbers.
   */
  async create(input: CreateTicketInput, user_id: string): Promise<Ticket> {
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

    const ticket: Ticket = this.toTicket(row, []);

    return ticket;
  }

  /**
   * With a `lock`, locks the ticket row until the transaction ends (SELECT ... FOR UPDATE), so
   * changes to one ticket run one at a time. `skip_locked` answers undefined for a ticket another
   * transaction holds. Only useful inside `transaction`.
   */
  async getById(ticketId: string, lock: TicketLock = 'none'): Promise<Ticket | undefined> {
    const query = this.db.select().from(tickets).where(eq(tickets.id, ticketId));
    const [row]: TicketRow[] =
      lock === 'none'
        ? await query
        : lock === 'wait'
          ? await query.for('update')
          : await query.for('update', { skipLocked: true });

    if (!row) return undefined;

    const stationRows: RunColumns[] = await this.db
      .select(runColumns)
      .from(stations)
      .where(eq(stations.ticket_id, ticketId))
      .orderBy(stations.created, stations.attempt);

    const ticket: Ticket = this.toTicket(row, stationRows);

    return ticket;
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

    const rows: { ticket: TicketRow; total: number }[] = await this.db
      .select({ ticket: tickets, total: sql<number>`count(*) over()`.mapWith(Number) })
      .from(tickets)
      .where(where)
      .orderBy(order(column), order(tickets.id))
      .limit(limit)
      .offset(offset);

    const data: TicketSummary[] = rows.map(({ ticket }) => this.toSummary(ticket));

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

  async updateState(ticketId: string, { status, station }: TicketState): Promise<void> {
    await this.db
      .update(tickets)
      .set({ status, station, modified: Date.now() })
      .where(eq(tickets.id, ticketId));
  }

  async createRun(ticketId: string, name: AgentStation, attempt: number): Promise<StationRecord> {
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

    if (!row) throw new Error(`Run of ticket '${ticketId}' was not saved`);

    const run: StationRecord = this.toStationRecord(row);

    return run;
  }

  async updateRun(runId: string, { status, output, reason }: RunReport): Promise<StationRecord> {
    const [row]: RunColumns[] = await this.db
      .update(stations)
      .set({ status, output, reason, modified: Date.now() })
      .where(eq(stations.id, runId))
      .returning(runColumns);

    if (!row) throw new NotFoundError(`Run '${runId}' does not exist`);

    const run: StationRecord = this.toStationRecord(row);

    return run;
  }

  /** The output document of the station's latest succeeded run. */
  async getLatestSucceededOutput(
    ticketId: string,
    name: AgentStation,
  ): Promise<Record<string, unknown> | undefined> {
    const [row]: Pick<StationRow, 'output'>[] = await this.db
      .select({ output: stations.output })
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

    return row?.output ?? undefined;
  }

  async createGate(ticketId: string, kind: GateKind): Promise<void> {
    const created: number = Date.now();

    await this.db.insert(gates).values({
      id: randomUUID(),
      ticket_id: ticketId,
      kind,
      status: 'open',
      created,
      modified: created,
    });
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
   * still running that started (moved to running) before `runningBefore`. Runs of tickets that are
   * cancelled, done or waiting, and runs of a station the ticket has left, are left out: they can no
   * longer move the ticket.
   */
  async listOverdueRuns(requestedBefore: number, runningBefore: number): Promise<OverdueRun[]> {
    const runs: OverdueRun[] = await this.db
      .select({ id: stations.id, ticket_id: stations.ticket_id })
      .from(stations)
      .innerJoin(tickets, eq(tickets.id, stations.ticket_id))
      .where(
        and(
          eq(tickets.status, 'in_progress'),
          eq(tickets.station, stations.name),
          or(
            and(eq(stations.status, 'requested'), lt(stations.created, requestedBefore)),
            and(eq(stations.status, 'running'), lt(stations.modified, runningBefore)),
          ),
        ),
      );

    return runs;
  }

  /** A run's status and timestamps. */
  async getRun(runId: string): Promise<RunTimes | undefined> {
    const [row]: RunTimes[] = await this.db
      .select({ status: stations.status, created: stations.created, modified: stations.modified })
      .from(stations)
      .where(eq(stations.id, runId));

    return row;
  }

  private toStationRecord({ id, name, status, attempt }: RunColumns): StationRecord {
    const run: StationRecord = stationRecordSchema.parse({ id, name, status, attempt });

    return run;
  }

  private toTicket(row: TicketRow, stationRows: RunColumns[]): Ticket {
    const ticket: Ticket = ticketSchema.parse({ ...this.toSummary(row), stations: stationRows });

    return ticket;
  }

  private toSummary(row: TicketRow): TicketSummary {
    const { risk_level, risk_reason, priority, project_id, created, modified, ...rest } = row;

    const summary: TicketSummary = ticketSummarySchema.parse({
      ...rest,
      ...(risk_level && {
        risk: { level: risk_level, ...(risk_reason && { reason: risk_reason }) },
      }),
      ...(priority && { priority }),
      ...(project_id && { project_id }),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return summary;
  }
}
