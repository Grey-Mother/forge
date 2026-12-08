import { stations, tickets, ticketsKeySeq } from '../../integrations/postgres/postgres.definitions';
import { StationRow, TicketRow } from '../../integrations/postgres/postgres.types';
import { CreateTicketInput, Ticket, ticketSchema } from './tickets.types';
import { Postgres } from '../../integrations/postgres';
import { env } from '../../helpers/env';
import { eq, sql } from 'drizzle-orm';
import { randomUUID } from 'crypto';

export class TicketsModel {
  constructor(private readonly db: Postgres) {}

  /**
   * Saves a submitted ticket as ready at intake. The key number is taken from the sequence inside
   * the insert itself, so a failed insert saves nothing and only leaves a gap in the numbers.
   */
  async create(input: CreateTicketInput, userId: string): Promise<Ticket> {
    const now: number = Date.now();

    const [row]: TicketRow[] = await this.db
      .insert(tickets)
      .values({
        id: randomUUID(),
        key: sql`${env.TICKET_KEY_PREFIX} || '-' || nextval(${ticketsKeySeq.seqName})`,
        title: input.title,
        description: input.description,
        type: input.type ?? 'triage',
        status: 'ready',
        origin: 'api',
        risk_level: input.risk?.level,
        risk_reason: input.risk?.reason,
        repositories: input.repositories,
        tags: input.tags ?? [],
        priority: input.priority,
        dod: input.dod,
        project_id: input.project_id,
        pipeline_id: randomUUID(),
        user_id: userId,
        station: 'intake',
        auto_approve: false,
        config_version: null,
        created: now,
        modified: now,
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

  // NOTE: Postgres stores risk as two columns and timestamps as epoch ms; unset columns are left out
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
