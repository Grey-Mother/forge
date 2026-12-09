import { TicketList, TicketPaging, TicketSummary, ListTicketsQuery } from './tickets.types';
import { CreateTicketInput, StationRequested, Ticket } from './tickets.types';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { Common, Headers } from '../../helpers/constants';
import { stationRequestedSchema } from './tickets.types';
import { NotFoundError } from '../../helpers/errors';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

export class TicketsService {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly producer: KafkaProducer,
  ) {}

  async createTicket(ctx: Context, input: CreateTicketInput): Promise<Ticket> {
    const userId: string = ctx.get(Headers.X_USER_ID);
    const ticket: Ticket = await this.ticketsModel.create(input, userId);

    return ticket;
  }

  async listTickets(query: ListTicketsQuery): Promise<TicketList> {
    const { sort = '-created', page = 1, limit = Common.DEFAULT_PAGE_SIZE, ...filters } = query;
    const paging: TicketPaging = { sort, page, limit: Math.min(limit, Common.MAX_PAGE_SIZE) };

    // NOTE: the page and the count are two queries, so a ticket created between them can skew total
    const [data, total]: [TicketSummary[], number] = await Promise.all([
      this.ticketsModel.list(filters, paging),
      this.ticketsModel.count(filters),
    ]);

    const list: TicketList = { metadata: { limit: paging.limit, page, total }, data };

    return list;
  }

  async deleteTicketById(ticketId: string): Promise<void> {
    const deleted: boolean = await this.ticketsModel.deleteById(ticketId);

    if (!deleted) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);
  }

  /**
   * Asks forge-controller to deploy an agent for a station. Every call is a new run with its own
   * run_id. Keyed by ticket_key, so the events of one ticket go to the same partition.
   */
  async publishStationRequested(
    ctx: Context,
    input: Omit<StationRequested, 'run_id'>,
  ): Promise<StationRequested> {
    const event: StationRequested = stationRequestedSchema.parse({
      ...input,
      run_id: randomUUID(),
    });

    const requestId: string | undefined = ctx.context[Headers.X_REQUEST_ID];
    const { run_id, ticket_key, station, attempt } = event;
    const log = { context: ctx.context, run_id, ticket_key, station, attempt };

    try {
      await this.producer.send({
        topic: env.KAFKA_STATION_REQUESTED_TOPIC,
        acks: env.KAFKA_ACKS,
        messages: [
          {
            key: ticket_key,
            value: JSON.stringify(event),
            headers: requestId ? { [Headers.X_REQUEST_ID]: requestId } : {},
          },
        ],
      });
    } catch (err) {
      logger.error({ err, ...log }, 'Failed to publish station.requested');

      throw err;
    }

    logger.info(log, 'Published station.requested');

    return event;
  }
}
