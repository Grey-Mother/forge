import { stations, tickets, ticketsKeySeq } from '../../integrations/postgres/postgres.definitions';
import { TicketFilters, TicketSummary, ticketSummarySchema } from './tickets.types';
import { StationRow, TicketRow } from '../../integrations/postgres/postgres.types';
import { CreateTicketInput, Ticket, ticketSchema } from './tickets.types';
import { and, arrayContains, asc, desc, eq, SQL, sql } from 'drizzle-orm';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { Postgres } from '../../integrations/postgres';
import { PgColumn } from 'drizzle-orm/pg-core';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';

export class TicketsModel {
  constructor(private readonly db: Postgres) {}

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

  async getById(ticketId: string): Promise<Ticket | undefined> {
    const [row]: TicketRow[] = await this.db.select().from(tickets).where(eq(tickets.id, ticketId));

    if (!row) return undefined;

    const stationRows: StationRow[] = await this.db
      .select()
      .from(stations)
      .where(eq(stations.ticket_id, ticketId))
      .orderBy(stations.created);

    const ticket: Ticket = this.toTicket(row, stationRows);

    return ticket;
  }

  /**
   * One page of tickets without their station records, so there is no query per ticket.
   * Ties are ordered by id, so rows with the same timestamp keep a stable order between pages.
   * The total comes from the same query (count(*) over()), so it always matches the returned rows.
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

  private toTicket(row: TicketRow, stationRows: StationRow[]): Ticket {
    const ticket: Ticket = ticketSchema.parse({
      ...this.toSummary(row),
      stations: stationRows.map(({ id, name, status, attempt }) => ({ id, name, status, attempt })),
    });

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
