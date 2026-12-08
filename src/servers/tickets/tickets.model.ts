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
  async create(input: CreateTicketInput, user_id: string): Promise<Ticket> {
    const { title, description, origin, risk, repositories, priority, dod, project_id } = input;
    const { type: type_, tags: tags_ } = input;
    const id: string = randomUUID();
    const type: Ticket['type'] = type_ ?? 'triage';
    const status: Ticket['status'] = 'ready';
    const risk_level: string | undefined = risk?.level;
    const risk_reason: string | undefined = risk?.reason;
    const tags: string[] = tags_ ?? [];
    const pipeline_id: string = randomUUID();
    const station: Ticket['station'] = 'intake';
    const auto_approve: boolean = false;
    const config_version: number = 1;
    const created: number = Date.now();
    const modified: number = created;

    const [row]: TicketRow[] = await this.db
      .insert(tickets)
      .values({
        id,
        key: sql`${env.TICKET_KEY_PREFIX} || '-' || nextval(${ticketsKeySeq.seqName})`,
        title,
        description,
        type,
        status,
        origin,
        risk_level,
        risk_reason,
        repositories,
        tags,
        priority,
        dod,
        project_id,
        pipeline_id,
        user_id,
        station,
        auto_approve,
        config_version,
        created,
        modified,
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
