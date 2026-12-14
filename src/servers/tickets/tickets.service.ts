import {
  reportedArtifactsSchema,
  MISSING_REVIEW_VERDICT,
  stationRequestedSchema,
  REVIEW_VERDICT_RANKS,
  AttachArtifactInput,
  ReportedPullRequest,
  STATION_AGENT_TYPES,
  reviewOutputSchema,
  CreateTicketInput,
  MergedPullRequest,
  PullRequestReview,
  ReportedArtifacts,
  AttachedArtifact,
  GateDecidedInput,
  PipelineDefaults,
  StationRequested,
  codeOutputSchema,
  riskOutputSchema,
  DecideGateInput,
  HeldPullRequest,
  EndedRunStatus,
  INPUT_STATIONS,
  PipelineAction,
  PipelineTicket,
  CheckedReport,
  GATE_STATIONS,
  PipelineInput,
  PipelineState,
  ReviewVerdict,
  RunEndedInput,
  RunReportBody,
  StationRecord,
  TicketFilters,
  AgentStation,
  GateDecision,
  LoggedTicket,
  PlanRunInput,
  RequestedRun,
  ReviewOutput,
  RiskPipeline,
  TicketStatus,
  DecidedGate,
  RISK_LEVELS,
  RunArtifact,
  RunResource,
  CodeOutput,
  OverdueRun,
  RiskOutput,
  RunOutcome,
  TicketList,
  Transition,
  LogFields,
  RiskLevel,
  RunReport,
  EndedRun,
  GateKind,
  OpenGate,
  Recorded,
  RunInput,
  Applied,
  Cutoffs,
  Station,
  isEnded,
  Ticket,
  Gate,
  Risk,
  Run,
} from './tickets.types';
import { CodeOutputProblems, RunReasons, Artifacts, Headers, Runs } from '../../helpers/constants';
import { BadRequestError, ConflictError, NotFoundError, toLoggable } from '../../helpers/errors';
import { stripNulFromDocument, isDocument, stripNul, isEmpty } from '../../helpers/utils';
import { toGitHubError, GitHubClient } from '../../integrations/github/github.client';
import { PullRequestRow, GateRow } from '../../integrations/postgres/postgres.types';
import { CreateArtifactInput, Artifact } from '../artifacts/artifacts.types';
import { GitHubPullRequest } from '../../integrations/github/github.types';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { MergeRefusals, GitHub } from '../../helpers/constants';
import { ArtifactsModel } from '../artifacts/artifacts.model';
import { RequestContext } from '../../middlewares/context';
import { Pagination } from '../../middlewares/paginate';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { ZodSafeParseResult } from 'zod';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

// NOTE: built-in pipeline defaults, until config_versions exists
const PIPELINE_DEFAULTS: PipelineDefaults = {
  // NOTE: a run and one retry
  MAX_ATTEMPTS: 2,
  // NOTE: a ticket whose risk has not been assessed yet gets the most careful pipeline
  UNSET_RISK: 'R3',
  RISKS: {
    R0: { skipPlan: true, planApproval: false, codeReview: false },
    R1: { skipPlan: false, planApproval: false, codeReview: true },
    R2: { skipPlan: false, planApproval: true, codeReview: true },
    R3: { skipPlan: false, planApproval: true, codeReview: true },
  },
};

/**
 * The only code that moves a ticket past ready. Each change runs in one transaction with the ticket
 * row locked: it records the change, asks `transition` for the next step and writes the ticket, run
 * and gate rows. station.requested is published, and GitHub called, after the commit, so nothing is
 * called from inside the transaction. A publish that fails leaves the run requested: the timeout
 * sweep fails it and the normal retry follows. A merge cut short leaves the ticket merge-pending:
 * the sweep merges it again.
 */
export class TicketsService {
  readonly shutdownPriority: number = 1;

  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  private closing: boolean = false;

  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly artifactsModel: ArtifactsModel,
    private readonly producer: KafkaProducer,
    private readonly github: GitHubClient,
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

    if (isPlanRun) {
      const input: PlanRunInput = await this.getPlanRunInput(ticket);

      return input;
    }

    const output: Record<string, unknown> | undefined = await this.getPreviousOutput(ticket, run);

    if (output) return output;

    if (!isCodeRun) throw new NotFoundError(`Run '${run.id}' has no input`);

    const input: PlanRunInput = await this.getPlanlessCodeRunInput(ctx.context, ticket, run);

    return input;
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
      // NOTE: calls the model directly because it must use the transaction's model
      const artifact: Artifact = await artifactsModel.createOrGet(item, Artifacts.AGENT_USER_ID);

      await this.attachOnce(model, ticketId, artifact.id, Artifacts.AGENT_USER_ID);

      saved.push(artifact);
    }

    const asSaved: RunArtifact[] = items.flatMap((item) =>
      saved
        .filter(({ url }) => url === item.url)
        .map(({ id, type, name, url }) => ({ id, type, name, url })),
    );

    return asSaved;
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
    const { skipPlan }: RiskPipeline = this.pipelineOf(ticket.risk?.level);

    if (!skipPlan) {
      logger.warn(
        { context, ticket_id: ticket.id, run_id: run.id },
        'Code run without a plan; giving it the task',
      );
    }

    const input: Promise<PlanRunInput> = this.getPlanRunInput(ticket);

    return input;
  }

  /** The steps the pipeline takes for a risk level; no risk counts as UNSET_RISK. */
  private pipelineOf(risk?: RiskLevel): RiskPipeline {
    const pipeline: RiskPipeline = PIPELINE_DEFAULTS.RISKS[risk ?? PIPELINE_DEFAULTS.UNSET_RISK];

    return pipeline;
  }

  /**
   * The pipeline's state machine: the ticket's state plus what happened gives its next state and
   * what to do. Pure, so it is tested as a table. Answers undefined for an input that does not fit
   * the state.
   */
  private transition(state: PipelineState, input: PipelineInput): Transition | undefined {
    switch (input.type) {
      case 'created': {
        const next: Transition | undefined = this.onCreated(state);

        return next;
      }
      case 'run_ended': {
        const next: Transition | undefined = this.onRunEnded(state, input);

        return next;
      }
      case 'gate_decided': {
        const next: Transition | undefined = this.onGateDecided(state, input);

        return next;
      }
      case 'merged': {
        const next: Transition | undefined = this.onMerged(state);

        return next;
      }
      case 'merge_failed': {
        const next: Transition | undefined = this.onMergeFailed(state);

        return next;
      }
      default: {
        const unhandled: never = input;

        return unhandled;
      }
    }
  }

  private isAgentStation(station: Station): station is AgentStation {
    const runsAgent: boolean = station in STATION_AGENT_TYPES;

    return runsAgent;
  }

  private requestRun(state: PipelineState, station: AgentStation): Transition {
    return {
      state: { ...state, status: 'in_progress', station },
      actions: [{ type: 'request_run', station }],
    };
  }

  private wait(state: PipelineState, gate?: GateKind): Transition {
    const actions: PipelineAction[] = gate ? [{ type: 'open_gate', kind: gate }] : [];

    return { state: { ...state, status: 'waiting' }, actions };
  }

  private end(state: PipelineState, status: TicketStatus): Transition {
    return { state: { ...state, status }, actions: [] };
  }

  private transitionMerge(state: PipelineState): Transition {
    return { state: { ...state, status: 'in_progress' }, actions: [{ type: 'merge' }] };
  }

  // NOTE: a merged ticket is done at deploy; rollout tracking comes later
  private done(state: PipelineState): Transition {
    return { state: { ...state, status: 'done', station: 'deploy' }, actions: [] };
  }

  private cancelAndClosePullRequests(state: PipelineState): Transition {
    return { state: { ...state, status: 'cancelled' }, actions: [{ type: 'close_pull_requests' }] };
  }

  private isInProgress(status: TicketStatus): boolean {
    const inProgress: boolean = status === 'in_progress';

    return inProgress;
  }

  private isWaiting(status: TicketStatus): boolean {
    const waiting: boolean = status === 'waiting';

    return waiting;
  }

  private isReview(station: Station): boolean {
    const review: boolean = station === 'review';

    return review;
  }

  private onCreated(state: PipelineState): Transition | undefined {
    const isNew: boolean = state.status === 'ready' && state.station === 'intake';

    if (!isNew) return undefined;

    const { skipPlan }: RiskPipeline = this.pipelineOf(state.risk);
    const first: AgentStation = skipPlan ? 'build' : 'plan';

    const next: Transition = this.requestRun(state, first);

    return next;
  }

  private onRunEnded(state: PipelineState, input: RunEndedInput): Transition | undefined {
    const { station } = input;
    const isCurrentRun: boolean = state.status === 'in_progress' && state.station === station;

    if (!isCurrentRun || !this.isAgentStation(station)) return undefined;

    const succeeded: boolean = input.status === 'succeeded';

    if (!succeeded) {
      const next: Transition = this.onRunNotSucceeded(state, station, input);

      return next;
    }

    switch (station) {
      case 'plan': {
        const next: Transition = this.onPlanned(state);

        return next;
      }
      case 'build': {
        const next: Transition = this.requestRun(state, 'review');

        return next;
      }
      case 'review': {
        const next: Transition = this.onReviewed(state, input.verdicts ?? []);

        return next;
      }
      default: {
        const unhandled: never = station;

        return unhandled;
      }
    }
  }

  private onPlanned(state: PipelineState): Transition {
    const { planApproval }: RiskPipeline = this.pipelineOf(state.risk);

    if (planApproval) {
      const next: Transition = this.wait(state, 'plan_approval');

      return next;
    }

    const next: Transition = this.requestRun(state, 'build');

    return next;
  }

  /**
   * Retries once. After that a plan that failed fails the ticket; anything else waits for a person.
   */
  private onRunNotSucceeded(
    state: PipelineState,
    station: AgentStation,
    { status, failures }: RunEndedInput,
  ): Transition {
    const canRetry: boolean = failures < PIPELINE_DEFAULTS.MAX_ATTEMPTS;

    if (canRetry) {
      const next: Transition = this.requestRun(state, station);

      return next;
    }

    const planFailed: boolean = station === 'plan' && status === 'failed';

    if (planFailed) {
      const next: Transition = this.end(state, 'failed');

      return next;
    }

    const next: Transition = this.wait(state);

    return next;
  }

  /**
   * Approved only when every pull request's verdict is approve; comment counts as changes requested.
   * There are no automatic fix rounds yet, so changes requested waits for a person.
   */
  private onReviewed(state: PipelineState, verdicts: readonly ReviewVerdict[]): Transition {
    const approved: boolean = verdicts.length > 0 && verdicts.every((v) => v === 'approve');

    if (!approved) {
      const next: Transition = this.wait(state);

      return next;
    }

    const { codeReview }: RiskPipeline = this.pipelineOf(state.risk);

    if (codeReview) {
      const next: Transition = this.wait(state, 'code_review');

      return next;
    }

    const next: Transition = this.transitionMerge(state);

    return next;
  }

  private onGateDecided(state: PipelineState, input: GateDecidedInput): Transition | undefined {
    const { kind, decision } = input;
    const isWaitingAtGate: boolean =
      state.status === 'waiting' && state.station === GATE_STATIONS[kind];

    if (!isWaitingAtGate) return undefined;

    switch (kind) {
      case 'plan_approval': {
        const next: Transition | undefined = this.onPlanDecided(state, decision);

        return next;
      }
      case 'code_review': {
        const next: Transition | undefined = this.onCodeReviewDecided(state, decision);

        return next;
      }
      default: {
        const unhandled: never = kind;

        return unhandled;
      }
    }
  }

  private onPlanDecided(state: PipelineState, decision: GateDecision): Transition {
    switch (decision) {
      case 'approved': {
        const next: Transition = this.requestRun(state, 'build');

        return next;
      }
      case 'changes_requested': {
        const next: Transition = this.requestRun(state, 'plan');

        return next;
      }
      case 'rejected': {
        const next: Transition = this.end(state, 'cancelled');

        return next;
      }
      default: {
        const unhandled: never = decision;

        return unhandled;
      }
    }
  }

  // NOTE: changes requested on code review keeps waiting until fix rounds exist
  private onCodeReviewDecided(state: PipelineState, decision: GateDecision): Transition {
    switch (decision) {
      case 'approved': {
        const next: Transition = this.transitionMerge(state);

        return next;
      }
      case 'changes_requested': {
        const next: Transition = this.wait(state);

        return next;
      }
      case 'rejected': {
        const next: Transition = this.cancelAndClosePullRequests(state);

        return next;
      }
      default: {
        const unhandled: never = decision;

        return unhandled;
      }
    }
  }

  /**
   * Done from in progress at review (forge's merge, or a person who merged while a review run was
   * still open) and from waiting at review (a person who merged on GitHub instead of at the gate).
   */
  private onMerged(state: PipelineState): Transition | undefined {
    const isAtReview: boolean =
      this.isReview(state.station) &&
      (this.isInProgress(state.status) || this.isWaiting(state.status));

    if (!isAtReview) return undefined;

    const next: Transition = this.done(state);

    return next;
  }

  // NOTE: a code_review gate, on R0 too, lets a person retry the merge, reject it or merge by hand
  private onMergeFailed(state: PipelineState): Transition | undefined {
    const isMerging: boolean = this.isReview(state.station) && this.isInProgress(state.status);

    if (!isMerging) return undefined;

    const next: Transition = this.wait(state, 'code_review');

    return next;
  }

  // NOTE: one move of a locked ticket: asks `transition` for the next step and writes its rows
  private async apply(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    input: PipelineInput,
    reason?: string,
  ): Promise<Applied> {
    const state: PipelineState = this.toState(ticket);
    const next: Transition | undefined = this.transition(state, input);
    const log = {
      ...this.logFields(context, ticket),
      reason: reason?.slice(0, Runs.LOGGED_REASON_LENGTH),
    };

    if (!next) {
      const refused: never = this.refuse(log, ticket, state, input);

      return refused;
    }

    const requested: RequestedRun[] = await this.performAll(model, ticket, next.actions);
    const runs: Run[] = [...ticket.stations, ...requested];
    const updated: Ticket = await model.updateState(ticket.id, next.state, runs);

    this.logMove(log, ticket, next);

    return { ticket: updated, requested, actions: next.actions };
  }

  private toState(ticket: PipelineTicket): PipelineState {
    const state: PipelineState = {
      status: ticket.status,
      station: ticket.station,
      ...(ticket.risk && { risk: ticket.risk.level }),
    };

    return state;
  }

  private refuse(
    log: object,
    ticket: PipelineTicket,
    state: PipelineState,
    input: PipelineInput,
  ): never {
    logger.warn({ ...log, state, input }, 'Refused an input that does not fit');

    throw new ConflictError(
      `Ticket '${ticket.id}' is ${ticket.status} at ${ticket.station}; it cannot take ${input.type}`,
    );
  }

  // NOTE: answers the runs the actions requested
  private async performAll(
    model: TicketsModel,
    ticket: PipelineTicket,
    actions: readonly PipelineAction[],
  ): Promise<RequestedRun[]> {
    const requested: RequestedRun[] = [];

    // NOTE: sequential on purpose: the rows are written on the transaction's one connection
    for (const action of actions) {
      const run: RequestedRun | undefined = await this.perform(model, ticket, action);

      if (run) requested.push(run);
    }

    return requested;
  }

  // NOTE: answers the run an action requested, if it requested one
  private async perform(
    model: TicketsModel,
    ticket: PipelineTicket,
    action: PipelineAction,
  ): Promise<RequestedRun | undefined> {
    switch (action.type) {
      case 'request_run': {
        const { station } = action;
        const attempt: number = this.nextAttempt(ticket.stations, station);
        const run: Run = await model.createRun(ticket.id, station, attempt);
        const requested: RequestedRun = { ...run, name: station };

        return requested;
      }
      case 'open_gate':
        await model.createGate(ticket.id, action.kind);

        return undefined;
      // NOTE: both call GitHub, so they run after the commit (afterCommit)
      case 'merge':
      case 'close_pull_requests':
        return undefined;
      default: {
        const unhandled: never = action;

        return unhandled;
      }
    }
  }

  private nextAttempt(runs: Run[], station: RequestedRun['name']): number {
    const attempts: number[] = runs.filter(({ name }) => name === station).map((r) => r.attempt);
    const attempt: number = Math.max(0, ...attempts) + 1;

    return attempt;
  }

  private logMove(log: object, ticket: PipelineTicket, next: Transition): void {
    const { status, station } = next.state;
    const moved = {
      ...log,
      from: { status: ticket.status, station: ticket.station },
      to: { status, station },
      actions: next.actions,
    };
    const opensGate: boolean = next.actions.some(({ type }) => type === 'open_gate');
    const failed: boolean = status === 'failed';
    const waitsWithoutGate: boolean = status === 'waiting' && !opensGate;
    const needsPerson: boolean = failed || waitsWithoutGate;

    if (needsPerson) {
      logger.warn(moved, 'Ticket needs a person');
    } else {
      logger.info(moved, 'Ticket moved');
    }
  }

  // NOTE: callers lock and check the gate first; a gate decided anyway is a conflict
  private async closeGate(
    model: TicketsModel,
    gateId: string,
    input: DecideGateInput,
    decidedBy: string,
  ): Promise<Gate> {
    const gate: Gate | undefined = await model.decideGate(gateId, input, decidedBy);

    if (!gate) throw new ConflictError(`Gate '${gateId}' was already decided`);

    return gate;
  }

  private isDone(ticket: PipelineTicket): boolean {
    const done: boolean = ticket.status === 'done';

    return done;
  }

  // NOTE: the fields every log line about a ticket carries
  private logFields(context: RequestContext, ticket: LoggedTicket): LogFields {
    const fields: LogFields = { context, ticket_id: ticket.id, ticket_key: ticket.key };

    return fields;
  }

  // NOTE: what forge reads from the run's output, and the risk it may report
  private async checkReport(
    model: TicketsModel,
    ticket: PipelineTicket,
    run: Run,
    reported: RunReport,
    log: object,
  ): Promise<CheckedReport> {
    const checked: CheckedReport = await this.checkOutput(model, ticket, run, reported, log);
    const risk: Risk | undefined = this.readRisk(run, checked.report);
    const withRisk: CheckedReport = { ...checked, ...(risk && { risk }) };

    return withRisk;
  }

  // NOTE: a bad output fails the run, its output kept, so the retry rules apply and show why
  private async checkOutput(
    model: TicketsModel,
    ticket: PipelineTicket,
    run: Run,
    report: RunReport,
    log: object,
  ): Promise<CheckedReport> {
    if (!this.isSucceeded(report)) return { report };

    switch (run.name) {
      case 'build': {
        const checked: CheckedReport = await this.checkCode(model, ticket, report, log);

        return checked;
      }
      case 'review': {
        const checked: CheckedReport = await this.checkReview(model, ticket, report, log);

        return checked;
      }
      case 'intake':
      case 'plan':
      case 'deploy':
        return { report };
      default: {
        const unhandled: never = run.name;

        return unhandled;
      }
    }
  }

  private async checkCode(
    model: TicketsModel,
    ticket: PipelineTicket,
    report: RunReport,
    log: object,
  ): Promise<CheckedReport> {
    const parsed: ZodSafeParseResult<CodeOutput> = codeOutputSchema.safeParse(report.output);
    const pullRequests: ReportedPullRequest[] = parsed.success
      ? parsed.data.result.pull_requests
      : [];

    const problem: string | undefined = await this.findCodeProblem(model, ticket, pullRequests);

    if (!problem) return { report, pullRequests };

    logger.warn({ ...log, problem }, 'A succeeded code run reported pull requests it cannot take');

    const failed: CheckedReport = { report: this.toFailed(report, RunReasons.INVALID_CODE_OUTPUT) };

    return failed;
  }

  // NOTE: one verdict per pull request of the run: one the review left out counts as changes requested
  private async checkReview(
    model: TicketsModel,
    ticket: PipelineTicket,
    report: RunReport,
    log: object,
  ): Promise<CheckedReport> {
    const parsed: ZodSafeParseResult<ReviewOutput> = reviewOutputSchema.safeParse(report.output);
    const reviews: PullRequestReview[] = parsed.success ? parsed.data.result.reviews : [];

    if (isEmpty(reviews)) {
      logger.warn(log, 'A succeeded review run has no verdicts; recording it as failed');

      const failed: CheckedReport = {
        report: this.toFailed(report, RunReasons.INVALID_REVIEW_OUTPUT),
      };

      return failed;
    }

    const pulls: PullRequestRow[] = await model.listPullRequests(ticket.id);
    const verdicts: ReviewVerdict[] = pulls.map((pull) => this.verdictOf(reviews, pull, log));
    const checked: CheckedReport = { report, verdicts };

    return checked;
  }

  private verdictOf(
    reviews: PullRequestReview[],
    pull: PullRequestRow,
    log: object,
  ): ReviewVerdict {
    const given: ReviewVerdict[] = reviews
      .filter((review) => this.isOf(review, pull))
      .map(({ verdict }) => verdict);

    if (isEmpty(given)) {
      logger.info(
        { ...log, repo: pull.repo, number: pull.number },
        'The review left out a pull request of the run; counted as changes requested',
      );

      return MISSING_REVIEW_VERDICT;
    }

    const worst: ReviewVerdict = given.reduce((kept, verdict) =>
      this.isWorse(verdict, kept) ? verdict : kept,
    );

    return worst;
  }

  private isWorse(verdict: ReviewVerdict, than: ReviewVerdict): boolean {
    const worse: boolean = REVIEW_VERDICT_RANKS[verdict] > REVIEW_VERDICT_RANKS[than];

    return worse;
  }

  private isOf({ repo, number }: PullRequestReview, pull: PullRequestRow): boolean {
    const same: boolean = repo.toLowerCase() === pull.repo && number === pull.number;

    return same;
  }

  // NOTE: why a code run's pull requests cannot be taken, or undefined when they can
  private async findCodeProblem(
    model: TicketsModel,
    ticket: PipelineTicket,
    pulls: ReportedPullRequest[],
  ): Promise<string | undefined> {
    const listed: string | undefined = this.findListProblem(ticket, pulls);

    if (listed) return listed;

    const held: PullRequestRow[] = await model.listHeldByLiveTickets(ticket.id, pulls);

    if (!isEmpty(held)) return CodeOutputProblems.HELD_BY_LIVE_TICKET;

    return undefined;
  }

  // NOTE: at least one, each in one of the ticket's repositories, none twice; repos case-insensitive
  private findListProblem(
    ticket: PipelineTicket,
    pulls: ReportedPullRequest[],
  ): string | undefined {
    const repositories: Set<string> = new Set(ticket.repositories.map((r) => r.toLowerCase()));
    const keys: Set<string> = new Set(
      pulls.map(({ repo, number }) => `${repo.toLowerCase()}#${number}`),
    );

    if (isEmpty(pulls)) return CodeOutputProblems.NO_PULL_REQUESTS;

    if (!pulls.every(({ repo }) => repositories.has(repo.toLowerCase())))
      return CodeOutputProblems.OUTSIDE_REPOSITORIES;

    if (keys.size < pulls.length) return CodeOutputProblems.DUPLICATE;

    return undefined;
  }

  // NOTE: optional: a missing risk is ignored and never fails the run
  private readRisk(run: Run, report: RunReport): Risk | undefined {
    if (!this.isSucceeded(report) || !this.isAgentStation(run.name)) return undefined;

    const parsed: ZodSafeParseResult<RiskOutput> = riskOutputSchema.safeParse(report.output);

    if (!parsed.success) return undefined;

    const reported: RiskOutput['result']['risk'] = parsed.data.result.risk;
    const reason: string = `raised by the ${STATION_AGENT_TYPES[run.name]} agent: ${reported.reason}`;
    const risk: Risk = { level: reported.level, reason: reason.slice(0, Runs.MAX_REASON_LENGTH) };

    return risk;
  }

  private toFailed(report: RunReport, reason: string): RunReport {
    const failed: RunReport = { ...report, status: 'failed', reason };

    return failed;
  }

  private isSucceeded(report: RunReport): boolean {
    const succeeded: boolean = report.status === 'succeeded';

    return succeeded;
  }

  // NOTE: squash-merges each one not merged yet; one that fails keeps GitHub's error as merge_error
  private async pullRequestsMerge(log: object, ticketId: string): Promise<boolean> {
    const pulls: PullRequestRow[] = await this.ticketsModel.listPullRequests(ticketId);

    // NOTE: another ticket's run reported them all since: nothing is merged, so a person decides
    if (isEmpty(pulls)) {
      logger.error(log, 'The ticket has no pull requests left to merge');

      return false;
    }

    const unmerged: PullRequestRow[] = this.toUnmerged(pulls);
    const merged: boolean[] = [];

    // NOTE: sequential, so a slow GitHub sees one call of forge's at a time
    for (const pull of unmerged) {
      const mergedOne: boolean = await this.mergeOne(log, pull);

      merged.push(mergedOne);
    }

    const allMerged: boolean = merged.every(Boolean);

    return allMerged;
  }

  // NOTE: best effort: a pull request that fails to close is logged and left open
  private async pullRequestsClose(log: object, ticketId: string): Promise<void> {
    const unmerged: PullRequestRow[] = await this.listUnmerged(ticketId);

    for (const pull of unmerged) {
      await this.closeOne(log, pull);
    }
  }

  private async listUnmerged(ticketId: string): Promise<PullRequestRow[]> {
    const pulls: PullRequestRow[] = await this.ticketsModel.listPullRequests(ticketId);
    const unmerged: PullRequestRow[] = this.toUnmerged(pulls);

    return unmerged;
  }

  private toUnmerged(pulls: PullRequestRow[]): PullRequestRow[] {
    const unmerged: PullRequestRow[] = pulls.filter((pull) => !this.isMerged(pull));

    return unmerged;
  }

  private async mergeOne(log: object, pull: PullRequestRow): Promise<boolean> {
    try {
      await this.squashMerge(pull);
    } catch (err) {
      const merged: boolean = await this.recordFailure(log, pull, err);

      return merged;
    }

    await this.ticketsModel.setMerged(pull.id);

    return true;
  }

  // NOTE: read first: one already merged on GitHub is only recorded, and REST cannot merge a draft
  private async squashMerge({ repo, number }: PullRequestRow): Promise<void> {
    const remote: GitHubPullRequest = await this.github.getPullRequest(repo, number);

    if (remote.merged) return;

    await this.checkMergeable(remote);

    if (remote.draft) await this.github.markReadyForReview(remote.node_id);

    await this.github.squashMerge(repo, number, remote.title);
  }

  // NOTE: an agent may report any number in the ticket's repositories; forge merges only its own
  private async checkMergeable(remote: GitHubPullRequest): Promise<void> {
    const botLogin: string = await this.github.getBotLogin();
    const refusal: string | undefined = this.findRefusal(remote, botLogin);

    if (refusal) throw new Error(refusal);
  }

  // NOTE: another replica or a person may have merged it first, so it counts as merged if it is now
  private async recordFailure(log: object, pull: PullRequestRow, err: unknown): Promise<boolean> {
    const { id, repo, number }: PullRequestRow = pull;
    const merged: boolean = await this.isMergedOnGitHub(log, pull);

    if (merged) {
      await this.ticketsModel.setMerged(id);

      return merged;
    }

    const error: string = toGitHubError(err);

    logger.warn({ ...log, repo, number, error }, 'Failed to merge a pull request');
    await this.ticketsModel.setMergeError(id, error);

    return merged;
  }

  // NOTE: a read that fails counts as not merged
  private async isMergedOnGitHub(log: object, { repo, number }: PullRequestRow): Promise<boolean> {
    try {
      const { merged }: GitHubPullRequest = await this.github.getPullRequest(repo, number);

      return merged;
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ ...log, repo, number, error }, 'Failed to read whether a pull request merged');

      return false;
    }
  }

  private async closeOne(log: object, { repo, number }: PullRequestRow): Promise<void> {
    try {
      await this.github.closePullRequest(repo, number);
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ ...log, repo, number, error }, 'Failed to close a pull request');
    }
  }

  // NOTE: why forge will not merge it, or undefined: it must be open, from its own repo, by the App
  private findRefusal(remote: GitHubPullRequest, botLogin: string): string | undefined {
    if (!this.isOpen(remote)) return MergeRefusals.CLOSED;

    if (!this.isFromBaseRepo(remote)) return MergeRefusals.FORK;

    if (!this.isOpenedBy(remote, botLogin)) return MergeRefusals.NOT_THE_APP;

    return undefined;
  }

  private isOpen({ state }: GitHubPullRequest): boolean {
    const open: boolean = state === GitHub.STATE.OPEN;

    return open;
  }

  // NOTE: a head repo that was deleted is null, so it counts as a fork
  private isFromBaseRepo({ head, base }: GitHubPullRequest): boolean {
    const headRepo: string | undefined = head.repo?.full_name.toLowerCase();
    const baseRepo: string = base.repo.full_name.toLowerCase();
    const same: boolean = headRepo === baseRepo;

    return same;
  }

  private isOpenedBy({ user }: GitHubPullRequest, botLogin: string): boolean {
    const author: string | undefined = user?.login.toLowerCase();
    const opened: boolean = author === botLogin.toLowerCase();

    return opened;
  }

  private isMerged(pull: PullRequestRow): boolean {
    const merged: boolean = pull.merged !== null;

    return merged;
  }

  // NOTE: what a move calls out to, once its transaction has committed
  private async afterCommit(context: RequestContext, applied: Applied): Promise<void> {
    const { ticket, actions } = applied;

    await this.publish(context, applied);

    if (actions.some((action) => this.isMerge(action))) await this.merge(context, ticket);

    if (actions.some((action) => this.isClose(action)))
      await this.closePullRequests(context, ticket);
  }

  private isMerge(action: PipelineAction): boolean {
    const merge: boolean = action.type === 'merge';

    return merge;
  }

  private isClose(action: PipelineAction): boolean {
    const close: boolean = action.type === 'close_pull_requests';

    return close;
  }

  private async publish(context: RequestContext, { ticket, requested }: Applied): Promise<void> {
    for (const run of requested) {
      try {
        await this.publishStationRequested(context, {
          run_id: run.id,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          station: run.name,
          agent_type: STATION_AGENT_TYPES[run.name],
          attempt: run.attempt,
          repositories: ticket.repositories,
        });
      } catch {
        // NOTE: logged by publishStationRequested; the run stays requested until the sweep fails it
        // and the normal retry follows
      }
    }
  }

  // NOTE: a merge that throws leaves the ticket merge-pending, so the sweep merges it again
  private async merge(context: RequestContext, ticket: LoggedTicket): Promise<void> {
    const log: LogFields = this.logFields(context, ticket);

    try {
      await this.pullRequestsMerge(log, ticket.id);

      const applied: Applied | undefined = await this.ticketsModel.transaction((model) =>
        this.applyMerge(model, context, ticket.id),
      );

      if (applied) await this.afterCommit(context, applied);
    } catch (err) {
      logger.error(
        { ...log, err: toLoggable(err) },
        'Failed to merge the pull requests; the sweep merges them again',
      );
    }
  }

  // NOTE: merged is read from the rows under the lock: the hook may have finished it first
  private async applyMerge(
    model: TicketsModel,
    context: RequestContext,
    ticketId: string,
  ): Promise<Applied | undefined> {
    const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, false);

    if (!ticket || !this.isMergePending(ticket)) {
      logger.info({ context, ticket_id: ticketId }, 'Dropped the merge of a ticket that moved on');

      return undefined;
    }

    const input: PipelineInput = await this.mergeResultOf(model, ticketId);
    const applied: Applied = await this.apply(model, context, ticket, input);

    return applied;
  }

  // NOTE: no pull requests is merge_failed: a person decides, nothing was merged
  private async mergeResultOf(model: TicketsModel, ticketId: string): Promise<PipelineInput> {
    const pulls: PullRequestRow[] = await model.listPullRequests(ticketId);
    const merged: boolean = !isEmpty(pulls) && pulls.every((pull) => this.isMerged(pull));
    const input: PipelineInput = merged ? { type: 'merged' } : { type: 'merge_failed' };

    return input;
  }

  // NOTE: in progress at review with no open run (also TicketsModel.listMergePending; change both)
  private isMergePending(ticket: PipelineTicket): boolean {
    const pending: boolean =
      this.isInProgress(ticket.status) && this.isReview(ticket.station) && !this.hasOpenRun(ticket);

    return pending;
  }

  private hasOpenRun(ticket: PipelineTicket): boolean {
    const open: boolean = ticket.stations.some(({ status }) => !isEnded(status));

    return open;
  }

  // NOTE: best effort: the ticket stays cancelled whatever GitHub answers
  private async closePullRequests(context: RequestContext, ticket: LoggedTicket): Promise<void> {
    const log: LogFields = this.logFields(context, ticket);

    try {
      await this.pullRequestsClose(log, ticket.id);
    } catch (err) {
      logger.error({ ...log, err: toLoggable(err) }, 'Failed to close the pull requests');
    }
  }

  // NOTE: the backstop for a merge cut short between the commit and GitHub, e.g. by a crash
  private async sweepMerges(cutoff: number, isClosing: () => boolean): Promise<void> {
    if (isClosing()) return;

    const pending: string[] = await this.ticketsModel.listMergePending(cutoff);

    // NOTE: sequential on purpose: each ticket takes its lock, and its merge calls GitHub
    for (const ticketId of pending) {
      if (isClosing()) return;

      const context: RequestContext = { [Headers.X_REQUEST_ID]: randomUUID(), ticket_id: ticketId };

      try {
        await this.mergeAgain(context, ticketId, cutoff);
      } catch (err) {
        logger.error(
          { err: toLoggable(err), context },
          'Failed to merge again a ticket left waiting for its merge',
        );
      }
    }
  }

  // NOTE: SKIP LOCKED, then bump modified, so one replica merges it; merged ones are skipped
  private async mergeAgain(
    context: RequestContext,
    ticketId: string,
    cutoff: number,
  ): Promise<void> {
    const claimed: PipelineTicket | undefined = await this.ticketsModel.transaction(
      async (model) => {
        const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, true);

        if (!ticket || !this.isMergePending(ticket) || !this.isModifiedBefore(ticket, cutoff))
          return undefined;

        await model.touch(ticketId);

        return ticket;
      },
    );

    if (!claimed) return;

    const log: LogFields = this.logFields(context, claimed);

    logger.warn(log, 'Merging again a ticket left waiting for its merge');

    await this.merge(context, claimed);
  }

  private isModifiedBefore(ticket: PipelineTicket, cutoff: number): boolean {
    const before: boolean = Date.parse(ticket.modified) < cutoff;

    return before;
  }

  // NOTE: one transaction under the ticket's lock: the gate closes with the move, or a 409
  async decideGate(ctx: Context, input: DecideGateInput): Promise<Gate> {
    const context: RequestContext = ctx.context;
    const open: Gate = ctx.state.gate;
    const userId: string = ctx.get(Headers.X_USER_ID);

    const decided: DecidedGate = await this.ticketsModel.transaction(async (model) => {
      const ticket: PipelineTicket = await this.lockGateTicket(model, open);
      const gate: Gate = await this.closeGate(model, open.id, input, userId);
      const decision: GateDecidedInput = {
        type: 'gate_decided',
        kind: gate.kind,
        decision: input.status,
      };

      const applied: Applied = await this.apply(model, context, ticket, decision);

      return { gate, applied };
    });

    await this.afterCommit(context, decided.applied);

    return decided.gate;
  }

  // NOTE: the gate's ticket, locked, while the gate is still the one it waits at
  private async lockGateTicket(
    model: TicketsModel,
    { id: gateId, ticket_id }: Gate,
  ): Promise<PipelineTicket> {
    const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticket_id, false);

    // NOTE: the ticket was deleted since the gate was read, and its gates with it
    if (!ticket) throw new NotFoundError(`Gate '${gateId}' does not exist`);

    if (!this.isOpenGate(ticket, gateId))
      throw new ConflictError(`Gate '${gateId}' was already decided`);

    return ticket;
  }

  private isOpenGate(ticket: PipelineTicket, gateId: string): boolean {
    const openGate: boolean = ticket.gate?.id === gateId;

    return openGate;
  }

  // NOTE: with its delivery in one transaction, the ticket locked first: a redelivery is a no-op
  async mergedOnGitHub(context: RequestContext, merged: MergedPullRequest): Promise<void> {
    const applied: Applied | undefined = await this.ticketsModel.transaction(async (model) => {
      const isNew: boolean = await model.saveDelivery(GitHub.PROVIDER, merged.delivery_id);

      if (!isNew) {
        logger.info({ context }, 'Ignored a GitHub delivery already applied');

        return undefined;
      }

      const merging: Applied | undefined = await this.recordPullRequest(model, context, merged);

      return merging;
    });

    if (applied) await this.afterCommit(context, applied);
  }

  // NOTE: only a pull request of the latest succeeded build run of a ticket still open counts
  private async recordPullRequest(
    model: TicketsModel,
    context: RequestContext,
    merged: MergedPullRequest,
  ): Promise<Applied | undefined> {
    const log: Record<string, unknown> = { context, repo: merged.repo, number: merged.number };
    const held: HeldPullRequest | undefined = await this.lockPullRequestTicket(model, merged);

    if (!held) {
      logger.info(log, 'Ignored a merged pull request of no open ticket');

      return undefined;
    }

    const { ticket, pull } = held;
    const pulls: PullRequestRow[] = await model.listPullRequests(ticket.id);

    if (!this.isOfRun(pull, pulls)) {
      logger.info(
        { ...log, ticket_id: ticket.id },
        'Ignored a merged pull request of an older run',
      );

      return undefined;
    }

    const applied: Applied | undefined = await this.finishWhenAllMerged(
      model,
      context,
      held,
      pulls,
      merged,
    );

    return applied;
  }

  private isOfRun(pull: PullRequestRow, pulls: PullRequestRow[]): boolean {
    const ofRun: boolean = pulls.some(({ id }) => id === pull.id);

    return ofRun;
  }

  // NOTE: records the merge; the ticket waits until every pull request of its run is merged
  private async finishWhenAllMerged(
    model: TicketsModel,
    context: RequestContext,
    { ticket, pull }: HeldPullRequest,
    pulls: PullRequestRow[],
    merged: MergedPullRequest,
  ): Promise<Applied | undefined> {
    await model.setMerged(pull.id);

    const unmerged: PullRequestRow[] = pulls.filter((p) => p.id !== pull.id && !this.isMerged(p));

    if (!isEmpty(unmerged)) {
      logger.info(
        { ...this.logFields(context, ticket), unmerged: unmerged.length, of: pulls.length },
        'Merged a pull request; the run has more to merge',
      );

      return undefined;
    }

    const applied: Applied | undefined = await this.finishMerged(model, context, ticket, merged);

    return applied;
  }

  // NOTE: the pull request and its ticket, locked, unless the ticket is done or cancelled
  private async lockPullRequestTicket(
    model: TicketsModel,
    merged: MergedPullRequest,
  ): Promise<HeldPullRequest | undefined> {
    const pull: PullRequestRow | undefined = await model.getPullRequest(merged.repo, merged.number);

    if (!pull) return undefined;

    const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(pull.ticket_id, false);

    // NOTE: read again under the lock: a run of another ticket may have taken it meanwhile
    const moved: boolean = await this.hasMoved(model, pull);

    // NOTE: recurses once: a pull request moves only off an ended ticket, to a live one it stays on
    if (moved) {
      const relocked: HeldPullRequest | undefined = await this.lockPullRequestTicket(model, merged);

      return relocked;
    }

    if (!ticket || this.isDone(ticket) || this.isCancelled(ticket)) return undefined;

    const held: HeldPullRequest = { ticket, pull };

    return held;
  }

  private async hasMoved(model: TicketsModel, pull: PullRequestRow): Promise<boolean> {
    const current: PullRequestRow | undefined = await model.getPullRequest(pull.repo, pull.number);
    const moved: boolean = current?.ticket_id !== pull.ticket_id;

    return moved;
  }

  // NOTE: a state that cannot take it is logged, not refused, or GitHub shows the delivery failed
  private async finishMerged(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    { merged_by }: MergedPullRequest,
  ): Promise<Applied | undefined> {
    const input: PipelineInput = { type: 'merged' };
    const state: PipelineState = this.toState(ticket);
    const fits: Transition | undefined = this.transition(state, input);

    if (!fits) {
      logger.warn(
        { ...this.logFields(context, ticket), status: ticket.status, station: ticket.station },
        'Refused a pull request merged on GitHub that the ticket cannot take',
      );

      return undefined;
    }

    const decidedBy: string = this.toDecidedBy(merged_by);

    if (this.isCodeReview(ticket.gate))
      await this.closeGate(model, ticket.gate.id, { status: 'approved' }, decidedBy);

    const applied: Applied = await this.apply(model, context, ticket, input);

    return applied;
  }

  private isCodeReview(gate: OpenGate | null): gate is OpenGate {
    const codeReview: boolean = gate?.kind === 'code_review';

    return codeReview;
  }

  // NOTE: github:<login>, or github alone when GitHub names no one
  private toDecidedBy(login: string | null): string {
    const decidedBy: string = login ? `${GitHub.DECIDED_BY_PREFIX}${login}` : GitHub.PROVIDER;

    return decidedBy;
  }

  private isCancelled(ticket: PipelineTicket): boolean {
    const cancelled: boolean = ticket.status === 'cancelled';

    return cancelled;
  }

  async create(ctx: Context, input: CreateTicketInput): Promise<Ticket> {
    const context: RequestContext = ctx.context;
    const userId: string = ctx.get(Headers.X_USER_ID);

    const applied: Applied = await this.ticketsModel.transaction(async (model) => {
      const created: PipelineTicket = await model.create(input, userId);

      const outcome: Applied = await this.apply(model, context, created, { type: 'created' });

      return outcome;
    });

    await this.afterCommit(context, applied);

    return applied.ticket;
  }

  /**
   * Records a run's report from its pod, under the ticket's lock. Only requested -> running -> ended
   * and requested -> ended change anything: a repeat is a quiet no-op, a report on an ended run or a
   * cancelled ticket a logged no-op. Otherwise the report's artifacts are saved and attached to the
   * ticket, the run is updated, and a run that ended moves the ticket on, unless the ticket is done.
   */
  async reportRun(ctx: Context, body: RunReportBody): Promise<Recorded> {
    const context: RequestContext = ctx.context;
    const { id: ticketId, run_id: runId } = ctx.params;
    const report: RunReport = this.toReport(body);
    const artifacts: CreateArtifactInput[] = this.readArtifacts(body);

    const recorded: Recorded = await this.ticketsModel.transaction(async (model) => {
      const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, false);

      if (!ticket) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);

      const run: Run | undefined = this.findRun(ticket, runId);

      if (!run) throw new NotFoundError(`Run '${runId}' does not exist`);

      const result: Recorded = await this.record(model, context, ticket, run, report, artifacts);

      return result;
    });

    if (recorded.applied) await this.afterCommit(context, recorded.applied);

    return recorded;
  }

  /**
   * Fails every run that is still requested or running past its timeout, as if its pod had
   * reported failed, so the normal retry rules apply, then merges again every ticket left
   * merge-pending past RUN_MERGE_TIMEOUT. Safe to run on several replicas at once. Stops between
   * tickets once the orchestrator is closing.
   */
  async sweep(): Promise<void> {
    const now: number = Date.now();
    const mergeCutoff: number = now - env.RUN_MERGE_TIMEOUT;

    await this.sweepRuns(now);
    await this.sweepMerges(mergeCutoff, (): boolean => this.closing);
  }

  private async sweepRuns(now: number): Promise<void> {
    const cutoffs: Cutoffs = {
      requested: now - env.RUN_REQUESTED_TIMEOUT,
      running: now - env.RUN_RUNNING_TIMEOUT,
    };
    const overdue: OverdueRun[] = await this.ticketsModel.listOverdueRuns(
      cutoffs.requested,
      cutoffs.running,
    );

    // NOTE: sequential on purpose: each run takes its ticket's lock
    for (const run of overdue) {
      if (this.closing) return;

      const context: RequestContext = {
        [Headers.X_REQUEST_ID]: randomUUID(),
        ticket_id: run.ticket_id,
      };

      try {
        const changed: boolean = await this.timeOut(context, run, cutoffs);

        if (changed) logger.warn({ context, run_id: run.id }, 'Failed a run that timed out');
      } catch (err) {
        logger.error({ err: toLoggable(err), context, run_id: run.id }, 'Failed to time out a run');
      }
    }
  }

  // NOTE: skips a tick while the last sweep is still running
  startSweep(): void {
    this.sweepTimer = setInterval((): void => {
      if (this.sweeping) return;

      this.sweeping = this.tick();
    }, env.RUN_SWEEP_INTERVAL);
  }

  // NOTE: a sweep that is still running stops at its next run, and resolves this once it has
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.sweepTimer);

    await this.sweeping;

    logger.info('Stopped the run timeout sweep');
  }

  private async tick(): Promise<void> {
    try {
      await this.sweep();
    } catch (err) {
      logger.error({ err: toLoggable(err) }, 'Run timeout sweep failed');
    } finally {
      this.sweeping = undefined;
    }
  }

  /**
   * Fails a run that is still overdue when read again under the ticket's lock, and answers whether
   * it did. A ticket another transaction holds is skipped (SKIP LOCKED) until the next sweep, so a
   * live report never waits on the sweep. A timeout counts as incomplete for the retry rules, so it
   * never fails the ticket.
   */
  private async timeOut(
    context: RequestContext,
    overdue: OverdueRun,
    cutoffs: Cutoffs,
  ): Promise<boolean> {
    const report: RunReport = { status: 'failed', reason: RunReasons.TIMEOUT };

    const recorded: Recorded | undefined = await this.ticketsModel.transaction(async (model) => {
      const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(
        overdue.ticket_id,
        true,
      );

      if (!ticket) return undefined;

      const run: Run | undefined = this.findRun(ticket, overdue.id);

      if (!this.isOverdue(cutoffs, run)) return undefined;

      const result: Recorded = await this.record(
        model,
        context,
        ticket,
        run,
        report,
        [],
        'incomplete',
      );

      return result;
    });

    if (recorded?.applied) await this.afterCommit(context, recorded.applied);

    return recorded?.changed ?? false;
  }

  /**
   * Records a report on a run of a ticket that is locked, with the artifacts it made. `countsAs`
   * overrides the ended status the retry rules see, for a timeout.
   */
  private async record(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    run: Run,
    reported: RunReport,
    artifacts: CreateArtifactInput[],
    countsAs?: EndedRunStatus,
  ): Promise<Recorded> {
    const log = {
      ...this.logFields(context, ticket),
      run_id: run.id,
      stored: run.status,
      reported: reported.status,
    };

    if (this.isIgnored(ticket, run, reported, log)) {
      const ignored: Recorded = await this.ignore(model, ticket, run);

      return ignored;
    }

    const withIds: RunReport = await this.saveArtifacts(model, ticket, reported, artifacts);
    const checked: CheckedReport = await this.checkReport(model, ticket, run, withIds, log);
    const updated: Run = await model.updateRun(run.id, checked.report);
    const resource: RunResource = this.toResource(ticket.id, updated, checked.report);
    const recorded: Recorded = { run: resource, changed: true };
    const { status } = checked.report;

    // NOTE: a run still going when its ticket was merged ends on the run row; the ticket stays done
    if (!isEnded(status) || this.isDone(ticket)) return recorded;

    const ended: EndedRun = { run: updated, checked, status: countsAs ?? status };
    const applied: Applied = await this.moveOn(model, context, ticket, ended);
    const moved: Recorded = { ...recorded, applied };

    return moved;
  }

  // NOTE: an ignored report answers the run as it is stored
  private async ignore(model: TicketsModel, ticket: PipelineTicket, run: Run): Promise<Recorded> {
    const outcome: RunOutcome = await model.getRunOutcome(run.id);
    const resource: RunResource = this.toResource(ticket.id, run, outcome);
    const ignored: Recorded = { run: resource, changed: false };

    return ignored;
  }

  // NOTE: saved before the run is updated, so its stored output document carries the artifacts' ids
  private async saveArtifacts(
    model: TicketsModel,
    ticket: PipelineTicket,
    reported: RunReport,
    artifacts: CreateArtifactInput[],
  ): Promise<RunReport> {
    const saved: RunArtifact[] = await this.saveRunArtifacts(model, ticket.id, artifacts);

    const withIds: RunReport = this.withArtifactIds(reported, saved);

    return withIds;
  }

  // NOTE: the output document with each item of result.artifacts as saved: the artifact's id, then the item
  private withArtifactIds(reported: RunReport, saved: RunArtifact[]): RunReport {
    const { output = {} }: RunReport = reported;
    const { result }: Record<string, unknown> = output;

    if (isEmpty(saved) || !isDocument(result)) return reported;

    const withIds: RunReport = {
      ...reported,
      output: { ...output, result: { ...result, artifacts: saved } },
    };

    return withIds;
  }

  // NOTE: a run that ended moves its ticket on, once what its output carries is saved
  private async moveOn(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    { run, checked, status }: EndedRun,
  ): Promise<Applied> {
    const log: LogFields = this.logFields(context, ticket);
    const withRun: PipelineTicket = this.withRun(ticket, run);
    const current: PipelineTicket = await this.saveOutput(model, log, withRun, run, checked);
    const input: RunEndedInput = {
      type: 'run_ended',
      station: run.name,
      status,
      failures: this.countFailures(current.stations, run),
      verdicts: checked.verdicts,
    };

    const applied: Applied = await this.apply(
      model,
      context,
      current,
      input,
      checked.report.reason,
    );

    return applied;
  }

  /**
   * A running report carries nothing else. An ended one is the run's output document, and its error
   * the run's reason, cut to Runs.MAX_REASON_LENGTH; a succeeded run has no reason. U+0000 is
   * dropped from both, since Postgres cannot store it.
   */
  private toReport(body: RunReportBody): RunReport {
    const { status, error } = body;
    const reason: string = stripNul(error ?? '').slice(0, Runs.MAX_REASON_LENGTH);
    const hasEnded: boolean = isEnded(status);
    const keepsReason: boolean = hasEnded && status !== 'succeeded' && reason.length > 0;

    const report: RunReport = {
      status,
      ...(hasEnded && { output: stripNulFromDocument(body) }),
      ...(keepsReason && { reason }),
    };

    return report;
  }

  /**
   * The `result.artifacts` of a report, without U+0000, to save; the list also stays in the output
   * document. Swagger validated the items but cannot state a rule between `status` and `result`:
   * a running report with the field is a 400.
   */
  private readArtifacts({ status, result }: RunReportBody): CreateArtifactInput[] {
    const { data }: ZodSafeParseResult<ReportedArtifacts> =
      reportedArtifactsSchema.safeParse(result);

    const isRunningWithArtifacts: boolean = !isEnded(status) && Boolean(data?.artifacts);

    if (isRunningWithArtifacts) {
      throw new BadRequestError('A running report cannot have result.artifacts');
    }

    const { artifacts = [] }: ReportedArtifacts = data ?? {};
    const items: CreateArtifactInput[] = artifacts.map(({ type, name, url }) => ({
      type,
      name: stripNul(name),
      url: stripNul(url),
    }));

    return items;
  }

  // NOTE: a repeat is a quiet no-op; a report on an ended run or a cancelled ticket a logged one
  private isIgnored(ticket: PipelineTicket, run: Run, reported: RunReport, log: object): boolean {
    const isRepeat: boolean = run.status === reported.status;
    const isTooLate: boolean = ticket.status === 'cancelled' || isEnded(run.status);

    if (isRepeat) return true;

    if (isTooLate)
      logger.warn(log, 'Ignored a report on a run that ended or a ticket that was cancelled');

    return isTooLate;
  }

  // NOTE: still requested or running past its timeout, as read under the lock
  private isOverdue(cutoffs: Cutoffs, run?: Run): run is Run {
    if (!run) return false;

    const isRequestedOverdue: boolean =
      run.status === 'requested' && run.created < cutoffs.requested;
    const isRunningOverdue: boolean = run.status === 'running' && run.modified < cutoffs.running;

    return isRequestedOverdue || isRunningOverdue;
  }

  private findRun(ticket: PipelineTicket, runId: string): Run | undefined {
    const run: Run | undefined = ticket.stations.find(({ id }) => id === runId);

    return run;
  }

  // NOTE: the ticket with `run` in place of its stored copy
  private withRun(ticket: PipelineTicket, run: Run): PipelineTicket {
    const stations: Run[] = ticket.stations.map((stored) => (stored.id === run.id ? run : stored));
    const current: PipelineTicket = { ...ticket, stations };

    return current;
  }

  // NOTE: the run with what its reports left: `error` is its reason, `result` that of its output document
  private toResource(ticketId: string, run: Run, { output, reason }: RunOutcome): RunResource {
    const { id, name, status, attempt, created, modified }: Run = run;
    const result: unknown = output?.result;

    const resource: RunResource = {
      id,
      ticket_id: ticketId,
      name,
      attempt,
      status,
      error: reason ?? null,
      result: isDocument(result) ? result : null,
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    };

    return resource;
  }

  // NOTE: the station's unsuccessful runs in a row, counting back from the run that just ended
  private countFailures(runs: Run[], ended: Run): number {
    const history: Run[] = runs
      .filter(({ name }) => name === ended.name)
      .toSorted((a, b) => b.attempt - a.attempt);
    const lastSuccess: number = history.findIndex(({ status }) => status === 'succeeded');
    const neverSucceeded: boolean = lastSuccess === -1;
    const failures: number = neverSucceeded ? history.length : lastSuccess;

    return failures;
  }

  /**
   * Writes what a succeeded run's output carries before the ticket moves: a code run's pull
   * requests, and a higher risk, which the transition then reads. Answers the ticket as it now is.
   */
  private async saveOutput(
    model: TicketsModel,
    log: LogFields,
    ticket: PipelineTicket,
    run: Run,
    { pullRequests, risk }: CheckedReport,
  ): Promise<PipelineTicket> {
    if (pullRequests) await this.savePullRequests(model, log, run, pullRequests);

    const current: PipelineTicket = await this.raiseRisk(model, ticket, risk);

    return current;
  }

  // NOTE: one an ended ticket held moves to this run; a live ticket's was refused in checkCode
  private async savePullRequests(
    model: TicketsModel,
    log: LogFields,
    run: Run,
    reported: ReportedPullRequest[],
  ): Promise<void> {
    const taken: PullRequestRow[] = await model.upsertPullRequests(log.ticket_id, run.id, reported);

    for (const { repo, number, ticket_id } of taken) {
      logger.warn(
        { ...log, repo, number, from_ticket_id: ticket_id },
        'Moved a pull request an ended ticket held to this one',
      );
    }
  }

  // NOTE: agents only raise risk and a person lowers it; an unset risk already counts as the highest
  private async raiseRisk(
    model: TicketsModel,
    ticket: PipelineTicket,
    risk?: Risk,
  ): Promise<PipelineTicket> {
    if (!risk || !ticket.risk || !this.isHigher(risk.level, ticket.risk.level)) return ticket;

    await model.updateRisk(ticket.id, risk);

    const raised: PipelineTicket = { ...ticket, risk };

    return raised;
  }

  private isHigher(level: RiskLevel, than: RiskLevel): boolean {
    const higher: boolean = RISK_LEVELS.indexOf(level) > RISK_LEVELS.indexOf(than);

    return higher;
  }
}
