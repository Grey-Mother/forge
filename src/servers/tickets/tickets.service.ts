import {
  CreateTicketInput,
  StationRequested,
  Ticket,
  stationRequestedSchema,
} from './tickets.types';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { Headers } from '../../helpers/constants';
import { AppError } from '../../helpers/errors';
import HttpStatusCodes from 'http-status-codes';
import { TicketsModel } from './tickets.model';
import { randomUUID } from 'node:crypto';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class TicketsService {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly producer: KafkaProducer,
  ) {}

  // TODO: run the intake gate (422 with a missing list), take the key from the project counter, insert as ready
  async createTicket(_ctx: Context, _input: CreateTicketInput): Promise<Ticket> {
    void this.ticketsModel;

    throw new AppError(HttpStatusCodes.NOT_IMPLEMENTED, 'Create ticket is not implemented');
  }

  /**
   * Asks forge-controller to deploy an agent for a station. Every call is a new run with its own
   * run_id. Keyed by ticket_key, so the events of one ticket stay in order.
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

    await this.producer.send({
      topic: env.KAFKA_STATION_REQUESTED_TOPIC,
      acks: env.KAFKA_ACKS,
      messages: [
        {
          key: event.ticket_key,
          value: JSON.stringify(event),
          headers: requestId === undefined ? {} : { [Headers.X_REQUEST_ID]: requestId },
        },
      ],
    });

    return event;
  }
}
