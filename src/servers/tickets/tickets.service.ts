import { Artifact, CreateArtifactInput, CreatedArtifact } from '../artifacts/artifacts.types';
import { isEnded, RunArtifact, stationRequestedSchema, TicketList } from './tickets.types';
import { StationRecord, StationRequested, Ticket, TicketFilters } from './tickets.types';
import { AttachArtifactInput, AttachedArtifact, PipelineTicket } from './tickets.types';
import { AgentStation, INPUT_STATIONS, PlanRunInput, RunInput } from './tickets.types';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { GateRow } from '../../integrations/postgres/postgres.types';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { ArtifactsService } from '../artifacts/artifacts.service';
import { ArtifactsModel } from '../artifacts/artifacts.model';
import { Artifacts, Headers } from '../../helpers/constants';
import { RequestContext } from '../../middlewares/context';
import { Pagination } from '../../middlewares/paginate';
import { pipelineOf } from './tickets.transition';
import { RiskPipeline } from './tickets.types';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class TicketsService {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly artifactsModel: ArtifactsModel,
    private readonly artifactsService: ArtifactsService,
    private readonly producer: KafkaProducer,
  ) {}

  /**
   * Returns the input a run starts from:
   * - plan run: a task built from the ticket.
   * - code run: the output of the latest succeeded plan run, or the task if the ticket has no plan
   *   station (R0).
   * - review run: the output of the latest succeeded code run.
   * A run that has ended, or a run of a cancelled ticket, has no input.
   */
  async getRunInput(ctx: Context): Promise<RunInput> {
    const ticket: Ticket = ctx.state.ticket;
    const run: StationRecord = this.getOpenRun(ticket, ctx.params.run_id);
    const isPlanRun: boolean = run.name === 'plan';
    const isCodeRun: boolean = run.name === 'build';

    if (isPlanRun) return this.getPlanRunInput(ticket);

    const output: Record<string, unknown> | undefined = await this.getPreviousOutput(ticket, run);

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
   * Attaches an artifact to the ticket under the ticket's lock, so parallel attaches to one ticket
   * cannot pass Artifacts.MAX_PER_TICKET together. Attaching an artifact the ticket already has
   * changes nothing.
   */
  async attachArtifact(ctx: Context, input: AttachArtifactInput): Promise<AttachedArtifact> {
    const ticketId: string = ctx.params.id;
    const userId: string = ctx.get(Headers.X_USER_ID);
    const { id: artifactId }: AttachArtifactInput = input;
    // NOTE: read before the transaction, so an attach never holds two connections of the pool
    const artifact: Artifact | undefined = await this.artifactsModel.getById(artifactId);

    const attached: AttachedArtifact = await this.ticketsModel.transaction(
      async (model: TicketsModel): Promise<AttachedArtifact> => {
        const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, false);

        if (!ticket) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);

        if (!artifact) throw new NotFoundError(`Artifact '${artifactId}' does not exist`);

        const created: boolean = await this.attachOnce(model, ticketId, artifactId, userId);
        const result: AttachedArtifact = { artifact, created };

        return result;
      },
    );

    return attached;
  }

  async detachArtifact(ctx: Context): Promise<void> {
    const ticketId: string = ctx.params.id;
    const artifactId: string = ctx.params.artifact_id;
    const detached: boolean = await this.ticketsModel.detachArtifact(ticketId, artifactId);

    if (!detached) {
      throw new NotFoundError(`Artifact '${artifactId}' is not attached to ticket '${ticketId}'`);
    }
  }

  /**
   * Saves the artifacts of a run report and attaches them to the ticket, inside the transaction
   * that records the report: going over Artifacts.MAX_PER_TICKET throws and rolls it all back.
   * Returns the report's items in their order, each with the id of the artifact it was saved as.
   */
  async saveRunArtifacts(
    model: TicketsModel,
    ticketId: string,
    items: CreateArtifactInput[],
  ): Promise<RunArtifact[]> {
    const artifactsModel: ArtifactsModel = model.artifacts();
    const inUrlOrder: CreateArtifactInput[] = this.uniqueByUrl(items);
    const saved: Artifact[] = [];

    // NOTE: sequential on purpose: the rows are written on the transaction's one connection
    for (const item of inUrlOrder) {
      const { artifact }: CreatedArtifact = await this.artifactsService.createOrGet(
        artifactsModel,
        item,
        Artifacts.AGENT_USER_ID,
      );

      await this.attachOnce(model, ticketId, artifact.id, Artifacts.AGENT_USER_ID);

      saved.push(artifact);
    }

    const withIds: RunArtifact[] = items.flatMap((item) =>
      saved.filter(({ url }) => url === item.url).map(({ id }) => ({ id, ...item })),
    );

    return withIds;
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

  // NOTE: false when the ticket already has the artifact; only a new link counts against the limit
  private async attachOnce(
    model: TicketsModel,
    ticketId: string,
    artifactId: string,
    userId: string,
  ): Promise<boolean> {
    const exists: boolean = await model.hasArtifact(ticketId, artifactId);

    if (exists) return false;

    const count: number = await model.countArtifacts(ticketId);
    const isFull: boolean = this.isFull(count);

    if (isFull) {
      throw new ConflictError(`Ticket '${ticketId}' has ${Artifacts.MAX_PER_TICKET} artifacts`);
    }

    await model.attachArtifact(ticketId, artifactId, userId);

    return true;
  }

  private isFull(count: number): boolean {
    return count >= Artifacts.MAX_PER_TICKET;
  }

  // NOTE: sorted by url, first of each url kept, so every report takes the unique-index locks in one order and cannot deadlock
  private uniqueByUrl(items: CreateArtifactInput[]): CreateArtifactInput[] {
    const urls: string[] = [...new Set(items.map(({ url }) => url))].toSorted();
    const sorted: CreateArtifactInput[] = urls.flatMap(
      (url) => items.find((item) => item.url === url) ?? [],
    );

    return sorted;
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
