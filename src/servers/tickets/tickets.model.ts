import {
  AgentStation,
  CreateTicketInput,
  GateKind,
  GateStatus,
  RunReport,
  StationRecord,
  Ticket,
  stationRecordSchema,
  ticketSchema,
} from './tickets.types';
import {
  gates,
  stations,
  tickets,
  ticketsKeySeq,
} from '../../integrations/postgres/postgres.definitions';
import { GateRow, StationRow, TicketRow } from '../../integrations/postgres/postgres.types';
import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import { Postgres } from '../../integrations/postgres';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';

export type TicketState = Pick<Ticket, 'status' | 'station'>;

export type OverdueRun = Pick<StationRow, 'id' | 'ticket_id'>;

export class TicketsModel {
  // Bound waits inside a transaction, so a stuck lock fails a request or a sweep instead of hanging it.
  private readonly LOCK_TIMEOUT_MS: number = 5_000;
  private readonly STATEMENT_TIMEOUT_MS: number = 15_000;

  constructor(private readonly db: Postgres) {}

  /**
   * Runs `work` in one transaction, with a model bound to it. Everything `work` writes commits
   * together or not at all. A lock wait over LOCK_TIMEOUT_MS or a statement over
   * STATEMENT_TIMEOUT_MS throws and rolls it back.
   */
  async transaction<T>(work: (model: TicketsModel) => Promise<T>): Promise<T> {
    const result: T = await this.db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SET LOCAL lock_timeout = ${this.LOCK_TIMEOUT_MS}`));
      await tx.execute(sql.raw(`SET LOCAL statement_timeout = ${this.STATEMENT_TIMEOUT_MS}`));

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
   * With `forUpdate`, locks the ticket row until the transaction ends (SELECT ... FOR UPDATE), so
   * changes to one ticket run one at a time. Only useful inside `transaction`.
   */
  async getById(
    ticketId: string,
    { forUpdate = false }: { forUpdate?: boolean } = {},
  ): Promise<Ticket | undefined> {
    const query = this.db.select().from(tickets).where(eq(tickets.id, ticketId));
    const [row]: TicketRow[] = forUpdate ? await query.for('update') : await query;

    if (!row) return undefined;

    const stationRows: StationRow[] = await this.db
      .select()
      .from(stations)
      .where(eq(stations.ticket_id, ticketId))
      .orderBy(stations.created, stations.attempt);

    const ticket: Ticket = this.toTicket(row, stationRows);

    return ticket;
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

    const [row]: StationRow[] = await this.db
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
      .returning();

    const run: StationRecord = this.toStationRecord(row);

    return run;
  }

  async updateRun(runId: string, { status, output, reason }: RunReport): Promise<StationRecord> {
    const [row]: StationRow[] = await this.db
      .update(stations)
      .set({ status, output, reason, modified: Date.now() })
      .where(eq(stations.id, runId))
      .returning();

    const run: StationRecord = this.toStationRecord(row);

    return run;
  }

  /** The output document of the station's latest succeeded run. */
  async getLatestSucceededOutput(ticketId: string, name: AgentStation): Promise<unknown> {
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

    return row?.output;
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
   * cancelled, done or waiting are left out: they can no longer move the ticket.
   */
  async listOverdueRuns(requestedBefore: number, runningBefore: number): Promise<OverdueRun[]> {
    const runs: OverdueRun[] = await this.db
      .select({ id: stations.id, ticket_id: stations.ticket_id })
      .from(stations)
      .innerJoin(tickets, eq(tickets.id, stations.ticket_id))
      .where(
        and(
          eq(tickets.status, 'in_progress'),
          or(
            and(eq(stations.status, 'requested'), lt(stations.created, requestedBefore)),
            and(eq(stations.status, 'running'), lt(stations.modified, runningBefore)),
          ),
        ),
      );

    return runs;
  }

  /** The row of a run that exists, timestamps included. */
  async getRun(runId: string): Promise<StationRow> {
    const [row]: StationRow[] = await this.db.select().from(stations).where(eq(stations.id, runId));

    return row;
  }

  private toStationRecord({ id, name, status, attempt }: StationRow): StationRecord {
    const run: StationRecord = stationRecordSchema.parse({ id, name, status, attempt });

    return run;
  }

  private toTicket(row: TicketRow, stationRows: StationRow[]): Ticket {
    const { risk_level, risk_reason, priority, project_id, created, modified, ...rest } = row;

    const ticket: Ticket = ticketSchema.parse({
      ...rest,
      ...(risk_level && {
        risk: { level: risk_level, ...(risk_reason && { reason: risk_reason }) },
      }),
      ...(priority && { priority }),
      ...(project_id && { project_id }),
      stations: stationRows.map(({ id, name, status, attempt }) => ({ id, name, status, attempt })),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return ticket;
  }
}
