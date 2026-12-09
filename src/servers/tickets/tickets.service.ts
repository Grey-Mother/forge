import { StationRecord, StationRequested, Ticket, TicketFilters } from './tickets.types';
import { AgentStation, INPUT_STATIONS, PlanRunInput, RunInput } from './tickets.types';
import { isEnded, stationRequestedSchema, TicketList } from './tickets.types';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { GateRow } from '../../integrations/postgres/postgres.types';
import { RequestContext } from '../../middlewares/context';
import { Pagination } from '../../middlewares/paginate';
import { NotFoundError } from '../../helpers/errors';
import { Headers } from '../../helpers/constants';
import { pipelineOf } from './tickets.transition';
import { RiskPipeline } from './tickets.types';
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
   * run the latest succeeded code run's output document. A run that has ended, or a run of a
   * cancelled ticket, has no input.
   */
  async getRunInput(ctx: Context): Promise<RunInput> {
    const ticket: Ticket = ctx.state.ticket;
    const runId: string = ctx.params.run_id;
    const run: StationRecord | undefined = ticket.stations.find(({ id }) => id === runId);
    const isCancelled: boolean = ticket.status === 'cancelled';

    if (!run) throw new NotFoundError(`Run '${runId}' does not exist`);

    if (isEnded(run.status)) throw new NotFoundError(`Run '${runId}' has ended`);

    if (isCancelled) throw new NotFoundError(`Ticket '${ticket.id}' was cancelled`);

    const isPlanRun: boolean = run.name === 'plan';

    if (isPlanRun) return this.getPlanRunInput(ticket);

    const from: AgentStation | undefined = INPUT_STATIONS[run.name];

    if (!from) throw new NotFoundError(`Run '${runId}' has no input`);

    const output: Record<string, unknown> | undefined =
      await this.ticketsModel.getLatestSucceededOutput(ticket.id, from);
    const isCodeRun: boolean = run.name === 'build';

    if (output) return output;

    if (!isCodeRun) throw new NotFoundError(`Run '${runId}' has no input`);

    const { skipPlan }: RiskPipeline = pipelineOf(ticket.risk?.level);

    // NOTE: a ticket that skips plan has no plan; on any other risk the approved plan is missing
    if (!skipPlan) {
      logger.warn(
        { context: ctx.context, ticket_id: ticket.id, run_id: run.id },
        'Code run without a plan; giving it the task',
      );
    }

    return this.getPlanRunInput(ticket);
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

  // NOTE: the ticket in the agent's words, plus what a person asked to change in the last plan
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
