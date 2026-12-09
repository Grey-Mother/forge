import {
  AgentStation,
  ENDED_RUN_STATUSES,
  INPUT_STATIONS,
  PlanRunInput,
  RunInput,
  RunStatus,
  StationRecord,
  StationRequested,
  Ticket,
} from './tickets.types';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { GateRow } from '../../integrations/postgres/postgres.types';
import { TicketFilters, TicketList } from './tickets.types';
import { RequestContext } from '../../middlewares/context';
import { stationRequestedSchema } from './tickets.types';
import { Pagination } from '../../middlewares/paginate';
import { NotFoundError } from '../../helpers/errors';
import { Headers } from '../../helpers/constants';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class TicketsService {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly producer: KafkaProducer,
  ) {}

  /**
   * What a run starts from. A plan run gets a task built from the ticket; a code run the latest
   * succeeded plan run's output document, or the task when the ticket skipped plan (R0); a review
   * run the latest succeeded code run's output document. A run that has ended has no input.
   */
  async getRunInput(ticket: Ticket, runId: string): Promise<RunInput> {
    const run: StationRecord | undefined = ticket.stations.find(({ id }) => id === runId);

    if (!run) throw new NotFoundError(`Run '${runId}' does not exist`);

    if ((ENDED_RUN_STATUSES as readonly RunStatus[]).includes(run.status)) {
      throw new NotFoundError(`Run '${runId}' has ended`);
    }

    if (run.name === 'plan') return this.getPlanRunInput(ticket);

    const from: AgentStation | undefined = INPUT_STATIONS[run.name];
    const output: Record<string, unknown> | undefined =
      from && (await this.ticketsModel.getLatestSucceededOutput(ticket.id, from));

    if (output) return output;

    if (run.name === 'build') {
      // R0 skips plan; on any other risk the approved plan is missing.
      if (ticket.risk?.level !== 'R0') {
        logger.warn(
          { ticket_id: ticket.id, run_id: run.id },
          'Code run without a plan; giving it the task',
        );
      }

      return this.getPlanRunInput(ticket);
    }

    throw new NotFoundError(`Run '${runId}' has no input`);
  }

  async listTickets(ctx: Context, filters: TicketFilters): Promise<TicketList> {
    const pagination: Pagination = ctx.state.pagination;
    const { page, limit } = pagination;

    const { data, total } = await this.ticketsModel.list(filters, pagination);
    const list: TicketList = { metadata: { limit, page, total }, data };

    return list;
  }

  async deleteTicketById(ticketId: string): Promise<void> {
    const deleted: boolean = await this.ticketsModel.deleteById(ticketId);

    if (!deleted) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);
  }

  /**
   * Asks forge-controller to deploy an agent for a run that forge has already saved. Keyed by
   * ticket_key, so the events of one ticket go to the same partition.
   */
  async publishStationRequested(
    context: RequestContext,
    input: StationRequested,
  ): Promise<StationRequested> {
    const requestId: string | undefined = context[Headers.X_REQUEST_ID];
    const { run_id, ticket_id, ticket_key, station, attempt } = input;
    const log = { context, run_id, ticket_id, ticket_key, station, attempt };

    try {
      const event: StationRequested = stationRequestedSchema.parse(input);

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

      logger.info(log, 'Published station.requested');

      return event;
    } catch (err) {
      logger.error({ err, ...log }, 'Failed to publish station.requested');

      throw err;
    }
  }

  // The ticket in the agent's words, plus what a person asked to change in the last plan.
  private async getPlanRunInput(ticket: Ticket): Promise<PlanRunInput> {
    const { id, title, description, dod } = ticket;
    const changes: GateRow | undefined = await this.ticketsModel.getLatestGate(
      id,
      'plan_approval',
      'changes_requested',
    );

    const sections: string[] = [
      `# ${title}`,
      description,
      `## Done when\n\n${dod.map((item) => `- ${item}`).join('\n')}`,
      ...(changes?.comment ? [`## Changes requested on the last plan\n\n${changes.comment}`] : []),
    ];

    const input: PlanRunInput = { task: sections.join('\n\n') };

    return input;
  }
}
