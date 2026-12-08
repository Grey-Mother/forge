import { CreateTicketInput, StationRequested, Ticket } from './tickets.types';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { stationRequestedSchema } from './tickets.types';
import { BadRequestError } from '../../helpers/errors';
import { Headers } from '../../helpers/constants';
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
    const userId: string | undefined = ctx.context[Headers.X_USER_ID];

    // NOTE: the swagger requires the header, but an empty value passes it and never reaches the context
    if (!userId) throw new BadRequestError(`The '${Headers.X_USER_ID}' header should not be empty`);

    const ticket: Ticket = await this.ticketsModel.create(input, userId);

    return ticket;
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
