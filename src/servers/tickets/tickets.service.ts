import { StationRecord, StationRequested, Ticket, TicketFilters } from './tickets.types';
import { AgentStation, INPUT_STATIONS, PlanRunInput, RunInput } from './tickets.types';
import { isEnded, stationRequestedSchema, TicketList } from './tickets.types';
import { Fix, FixSource, fixSourceSchema } from './tickets.types';
import { ZodSafeParseResult } from 'zod';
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
   * run the latest succeeded code run's output document. A code run on a ticket whose earlier code
   * run left open PRs is a fix run: its plan carries result.fix, the branch and PRs to fix. A run
   * that has ended, or a run of a cancelled ticket, has no input.
   */
  async getRunInput(ctx: Context): Promise<RunInput> {
    const ticket: Ticket = ctx.state.ticket;
    const run: StationRecord = this.getOpenRun(ticket, ctx.params.run_id);
    const isPlanRun: boolean = run.name === 'plan';
    const isCodeRun: boolean = run.name === 'build';

    if (isPlanRun) return this.getPlanRunInput(ticket);

    const output: Record<string, unknown> | undefined = await this.getPreviousOutput(ticket, run);

    if (output && isCodeRun) return this.withFix(ticket, output);

    if (output) return output;

    if (!isCodeRun) throw new NotFoundError(`Run '${run.id}' has no input`);

    return this.getPlanlessCodeRunInput(ctx.context, ticket, run);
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

  // NOTE: a run can take input until it ends or its ticket is cancelled
  private getOpenRun(ticket: Ticket, runId: string): StationRecord {
    const run: StationRecord | undefined = ticket.stations.find(({ id }) => id === runId);
    const isCancelled: boolean = ticket.status === 'cancelled';

    if (!run) throw new NotFoundError(`Run '${runId}' does not exist`);

    if (isEnded(run.status)) throw new NotFoundError(`Run '${runId}' has ended`);

    if (isCancelled) throw new NotFoundError(`Ticket '${ticket.id}' was cancelled`);

    return run;
  }

  // NOTE: the latest succeeded output of the station this run builds on: plan for code, code for review
  private async getPreviousOutput(
    ticket: Ticket,
    run: StationRecord,
  ): Promise<Record<string, unknown> | undefined> {
    const from: AgentStation | undefined = INPUT_STATIONS[run.name];

    if (!from) return undefined;

    const output: Record<string, unknown> | undefined =
      await this.ticketsModel.getLatestSucceededOutput(ticket.id, from);

    return output;
  }

  // NOTE: the plan as is, unless an earlier code run left open PRs; then the plan plus result.fix
  private async withFix(
    ticket: Ticket,
    plan: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const earlier: Record<string, unknown> | undefined =
      await this.ticketsModel.getLatestSucceededOutput(ticket.id, 'build');
    const fix: Fix | undefined = this.toFix(earlier);

    if (!fix) return plan;

    const result: Record<string, unknown> = { ...(plan.result as object), fix };

    return { ...plan, result };
  }

  private toFix(output: Record<string, unknown> | undefined): Fix | undefined {
    const parsed: ZodSafeParseResult<FixSource> = fixSourceSchema.safeParse(output);

    if (!parsed.success) return undefined;

    const { branch, pull_requests } = parsed.data.result;
    const open: Fix['pull_requests'] = pull_requests
      .filter(({ state }) => state === 'open')
      .map(({ repo, number, url }) => ({ repo, number, url }));

    if (open.length === 0) return undefined;

    return { branch, pull_requests: open };
  }

  // NOTE: a ticket that skips plan (R0) has no plan; on any other risk the approved plan is missing
  private getPlanlessCodeRunInput(
    context: RequestContext,
    ticket: Ticket,
    run: StationRecord,
  ): Promise<PlanRunInput> {
    const { skipPlan }: RiskPipeline = pipelineOf(ticket.risk?.level);

    if (!skipPlan) {
      logger.warn(
        { context, ticket_id: ticket.id, run_id: run.id },
        'Code run without a plan; giving it the task',
      );
    }

    return this.getPlanRunInput(ticket);
  }
}
