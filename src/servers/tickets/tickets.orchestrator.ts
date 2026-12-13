import { CodeOutputProblems, GitHub, Headers, RunReasons, Runs } from '../../helpers/constants';
import { PipelineAction, PipelineInput, PipelineState, PipelineTicket } from './tickets.types';
import { isEnded, reviewOutputSchema, riskOutputSchema, RISK_LEVELS } from './tickets.types';
import { isAgentStation, isInProgress, isReview, transition } from './tickets.transition';
import { codeOutputSchema, CodeOutput, ReviewOutput, RiskOutput } from './tickets.types';
import { RequestedRun, Recorded, ReviewVerdict, Run, RunReport } from './tickets.types';
import { DecidedGate, DecideGateInput, Gate, GateDecidedInput } from './tickets.types';
import { Applied, CheckedReport, CreateTicketInput, Cutoffs } from './tickets.types';
import { ConflictError, NotFoundError, toLoggable } from '../../helpers/errors';
import { PullRequestRow } from '../../integrations/postgres/postgres.types';
import { MISSING_REVIEW_VERDICT, PullRequestReview } from './tickets.types';
import { isMerged, TicketsPullRequests } from './tickets.pull-requests';
import { RunEndedInput, StationRecord, Ticket } from './tickets.types';
import { ReportedPullRequest, Risk, RiskLevel } from './tickets.types';
import { EndedRun, HeldPullRequest, LogFields } from './tickets.types';
import { STATION_AGENT_TYPES, Transition } from './tickets.types';
import { REVIEW_VERDICTS_WORST_FIRST } from './tickets.types';
import { MergedPullRequest, OpenGate } from './tickets.types';
import { riskSentSchema, RiskSent } from './tickets.types';
import { RequestContext } from '../../middlewares/context';
import { LoggedTicket, OverdueRun } from './tickets.types';
import { TicketsService } from './tickets.service';
import { ZodError, ZodSafeParseResult } from 'zod';
import { EndedRunStatus } from './tickets.types';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { isEmpty } from '../../helpers/utils';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

/**
 * The only code that moves a ticket past ready. Each change runs in one transaction with the ticket
 * row locked: it records the change, asks `transition` for the next step and writes the ticket, run
 * and gate rows. station.requested is published, and GitHub called, after the commit, so nothing is
 * called from inside the transaction. A publish that fails leaves the run requested: the timeout
 * sweep fails it and the normal retry follows. A merge cut short leaves the ticket merge-pending:
 * the sweep merges it again.
 */
export class TicketsOrchestrator {
  readonly shutdownPriority: number = 1;

  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  private closing: boolean = false;

  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly ticketsService: TicketsService,
    private readonly pullRequests: TicketsPullRequests,
  ) {}

  async create(ctx: Context, input: CreateTicketInput): Promise<Ticket> {
    const context: RequestContext = ctx.context;
    const userId: string = ctx.get(Headers.X_USER_ID);

    const applied: Applied = await this.ticketsModel.transaction(async (model) => {
      const created: PipelineTicket = await model.create(input, userId);

      return this.apply(model, context, created, { type: 'created' });
    });

    await this.afterCommit(context, applied);

    return applied.ticket;
  }

  /**
   * Records a run's report from its pod, under the ticket's lock. Only requested -> running -> ended
   * and requested -> ended change anything: a repeat is a quiet no-op, a report on an ended run or a
   * cancelled ticket a logged no-op. Otherwise the run is updated, and a run that ended moves the
   * ticket on, unless the ticket is done.
   */
  async reportRun(ctx: Context, report: RunReport): Promise<Recorded> {
    const context: RequestContext = ctx.context;
    const { id: ticketId, run_id: runId } = ctx.params;

    const recorded: Recorded = await this.ticketsModel.transaction(async (model) => {
      const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, false);

      if (!ticket) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);

      const run: Run | undefined = this.findRun(ticket, runId);

      if (!run) throw new NotFoundError(`Run '${runId}' does not exist`);

      return this.record(model, context, ticket, run, report);
    });

    if (recorded.applied) await this.afterCommit(context, recorded.applied);

    return recorded;
  }

  /**
   * Decides an open gate and moves its ticket on, in one transaction under the ticket's lock, so the
   * gate closes with the move or not at all. Only the ticket's open gate can be decided: a gate
   * decided since, also by a request at the same time, is 409.
   */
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

  /**
   * Applies a pull request merged on GitHub in one transaction with its delivery, so a redelivery
   * changes nothing and a failure saves neither. The ticket is locked before its pull requests are
   * counted, so two deliveries at once for a two-repo run cannot each miss the other's merge.
   */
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

    const unmerged: PullRequestRow[] = pulls.filter((p) => p.id !== pull.id && !isMerged(p));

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

  /**
   * Feeds merged once every pull request is merged, closing an open code_review gate as approved by
   * the person who merged. A state that cannot take it is logged, not refused: GitHub would show
   * the delivery as failed.
   */
  private async finishMerged(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    { merged_by }: MergedPullRequest,
  ): Promise<Applied | undefined> {
    const input: PipelineInput = { type: 'merged' };
    const state: PipelineState = this.toState(ticket);
    const fits: Transition | undefined = transition(state, input);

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

  private isCodeReview(gate: OpenGate | null): gate is OpenGate {
    const codeReview: boolean = gate?.kind === 'code_review';

    return codeReview;
  }

  // NOTE: github:<login>, or github alone when GitHub names no one
  private toDecidedBy(login: string | null): string {
    const decidedBy: string = login ? `${GitHub.DECIDED_BY_PREFIX}${login}` : GitHub.PROVIDER;

    return decidedBy;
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
    await this.sweepMerges(mergeCutoff);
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

  // NOTE: the backstop for a merge cut short between the commit and GitHub, e.g. by a crash
  private async sweepMerges(cutoff: number): Promise<void> {
    const pending: string[] = await this.ticketsModel.listMergePending(cutoff);

    // NOTE: sequential on purpose: each ticket takes its lock, and its merge calls GitHub
    for (const ticketId of pending) {
      if (this.closing) return;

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

  /**
   * Merges a ticket still merge-pending past the cutoff when read again under its lock. A ticket
   * another transaction holds is skipped (SKIP LOCKED); one it claims has its modified bumped, so
   * other replicas skip it too. Safe to repeat: merged pull requests are skipped.
   */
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

    logger.warn(
      this.logFields(context, claimed),
      'Merging again a ticket left waiting for its merge',
    );

    await this.merge(context, claimed);
  }

  private isModifiedBefore(ticket: PipelineTicket, cutoff: number): boolean {
    const before: boolean = Date.parse(ticket.modified) < cutoff;

    return before;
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

      return this.record(model, context, ticket, run, report, 'incomplete');
    });

    if (recorded?.applied) await this.afterCommit(context, recorded.applied);

    return recorded?.changed ?? false;
  }

  /**
   * Records a report on a run of a ticket that is locked. `countsAs` overrides the ended status the
   * retry rules see, for a timeout.
   */
  private async record(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    run: Run,
    reported: RunReport,
    countsAs?: EndedRunStatus,
  ): Promise<Recorded> {
    const log = {
      ...this.logFields(context, ticket),
      run_id: run.id,
      stored: run.status,
      reported: reported.status,
    };

    if (this.isIgnored(ticket, run, reported, log)) {
      const ignored: Recorded = { run: this.toRecord(run), changed: false };

      return ignored;
    }

    const checked: CheckedReport = await this.checkReport(model, ticket, run, reported, log);
    const updated: Run = await model.updateRun(run.id, checked.report);
    const recorded: Recorded = { run: this.toRecord(updated), changed: true };
    const { status } = checked.report;

    // NOTE: a run still going when its ticket was merged ends on the run row; the ticket stays done
    if (!isEnded(status) || this.isDone(ticket)) return recorded;

    const ended: EndedRun = { run: updated, checked, status: countsAs ?? status };
    const applied: Applied = await this.moveOn(model, context, ticket, ended);
    const moved: Recorded = { ...recorded, applied };

    return moved;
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

  // NOTE: a repeat is a quiet no-op; a report on an ended run or a cancelled ticket a logged one
  private isIgnored(ticket: PipelineTicket, run: Run, reported: RunReport, log: object): boolean {
    const isRepeat: boolean = run.status === reported.status;
    const isTooLate: boolean = ticket.status === 'cancelled' || isEnded(run.status);

    if (isRepeat) return true;

    if (isTooLate)
      logger.warn(log, 'Ignored a report on a run that ended or a ticket that was cancelled');

    return isTooLate;
  }

  private isDone(ticket: PipelineTicket): boolean {
    const done: boolean = ticket.status === 'done';

    return done;
  }

  private isCancelled(ticket: PipelineTicket): boolean {
    const cancelled: boolean = ticket.status === 'cancelled';

    return cancelled;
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

  // NOTE: still requested or running past its timeout, as read under the lock
  private isOverdue(cutoffs: Cutoffs, run?: Run): run is Run {
    if (!run) return false;

    const isRequestedOverdue: boolean =
      run.status === 'requested' && run.created < cutoffs.requested;
    const isRunningOverdue: boolean = run.status === 'running' && run.modified < cutoffs.running;

    return isRequestedOverdue || isRunningOverdue;
  }

  private async apply(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    input: PipelineInput,
    reason?: string,
  ): Promise<Applied> {
    const state: PipelineState = this.toState(ticket);
    const next: Transition | undefined = transition(state, input);
    const log = {
      ...this.logFields(context, ticket),
      reason: reason?.slice(0, Runs.LOGGED_REASON_LENGTH),
    };

    if (!next) return this.refuse(log, ticket, state, input);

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

  /**
   * Merges the ticket's pull requests on GitHub, then feeds merged or merge_failed through the
   * pipeline under the ticket's lock. A merge that throws leaves the ticket merge-pending, for the
   * sweep to merge again.
   */
  private async merge(context: RequestContext, ticket: LoggedTicket): Promise<void> {
    const log = this.logFields(context, ticket);

    try {
      await this.pullRequests.merge(log, ticket.id);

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

  /**
   * Only while the ticket still waits for this merge: the hook may have finished it first. Merged
   * is read from the pull request rows under the lock, not from what the merge call answered.
   */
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
    const merged: boolean = !isEmpty(pulls) && pulls.every((pull) => isMerged(pull));
    const input: PipelineInput = merged ? { type: 'merged' } : { type: 'merge_failed' };

    return input;
  }

  // NOTE: in progress at review with no open run (also TicketsModel.listMergePending; change both)
  private isMergePending(ticket: PipelineTicket): boolean {
    const pending: boolean =
      isInProgress(ticket.status) && isReview(ticket.station) && !this.hasOpenRun(ticket);

    return pending;
  }

  private hasOpenRun(ticket: PipelineTicket): boolean {
    const open: boolean = ticket.stations.some(({ status }) => !isEnded(status));

    return open;
  }

  // NOTE: best effort: the ticket stays cancelled whatever GitHub answers
  private async closePullRequests(context: RequestContext, ticket: LoggedTicket): Promise<void> {
    const log = this.logFields(context, ticket);

    try {
      await this.pullRequests.close(log, ticket.id);
    } catch (err) {
      logger.error({ ...log, err: toLoggable(err) }, 'Failed to close the pull requests');
    }
  }

  private async publish(context: RequestContext, { ticket, requested }: Applied): Promise<void> {
    for (const run of requested) {
      try {
        await this.ticketsService.publishStationRequested(context, {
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

  // NOTE: the fields every log line about a ticket carries
  private logFields(context: RequestContext, ticket: LoggedTicket): LogFields {
    const fields: LogFields = { context, ticket_id: ticket.id, ticket_key: ticket.key };

    return fields;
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

  private toRecord({ id, name, status, attempt }: Run): StationRecord {
    const record: StationRecord = { id, name, status, attempt };

    return record;
  }

  private nextAttempt(runs: Run[], station: RequestedRun['name']): number {
    const attempts: number[] = runs.filter(({ name }) => name === station).map((r) => r.attempt);
    const attempt: number = Math.max(0, ...attempts) + 1;

    return attempt;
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

  // NOTE: what forge reads from the run's output, and the risk it may report
  private async checkReport(
    model: TicketsModel,
    ticket: PipelineTicket,
    run: Run,
    reported: RunReport,
    log: object,
  ): Promise<CheckedReport> {
    const checked: CheckedReport = await this.checkOutput(model, ticket, run, reported, log);
    const risk: Risk | undefined = this.readRisk(run, checked.report, log);
    const withRisk: CheckedReport = { ...checked, ...(risk && { risk }) };

    return withRisk;
  }

  /**
   * A succeeded code run must list pull requests it may take and a succeeded review run carry
   * verdicts. One that does not is recorded as failed with its output kept, so the normal retry
   * rules apply and the cause stays on the run.
   */
  private async checkOutput(
    model: TicketsModel,
    ticket: PipelineTicket,
    run: Run,
    report: RunReport,
    log: object,
  ): Promise<CheckedReport> {
    if (!this.isSucceeded(report)) return { report };

    switch (run.name) {
      case 'build':
        return this.checkCode(model, ticket, report, log);
      case 'review':
        return this.checkReview(model, ticket, report, log);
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

    const worst: ReviewVerdict | undefined = REVIEW_VERDICTS_WORST_FIRST.find((verdict) =>
      given.includes(verdict),
    );

    if (worst) return worst;

    logger.info(
      { ...log, repo: pull.repo, number: pull.number },
      'The review left out a pull request of the run; counted as changes requested',
    );

    return MISSING_REVIEW_VERDICT;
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

  // NOTE: optional: a missing or invalid risk is ignored and never fails the run
  private readRisk(run: Run, report: RunReport, log: object): Risk | undefined {
    if (!this.isSucceeded(report) || !isAgentStation(run.name)) return undefined;

    const parsed: ZodSafeParseResult<RiskOutput> = riskOutputSchema.safeParse(report.output);

    if (!parsed.success) {
      this.warnInvalidRisk(report, parsed.error, log);

      return undefined;
    }

    const reported: RiskOutput['result']['risk'] = parsed.data.result.risk;
    const reason: string = `raised by the ${STATION_AGENT_TYPES[run.name]} agent: ${reported.reason}`;
    const risk: Risk = { level: reported.level, reason: reason.slice(0, Runs.MAX_REASON_LENGTH) };

    return risk;
  }

  // NOTE: logged only when result.risk was sent, so the agent's output can be fixed
  private warnInvalidRisk(report: RunReport, error: ZodError, log: object): void {
    const sent: ZodSafeParseResult<RiskSent> = riskSentSchema.safeParse(report.output);

    if (!sent.success || this.isMissing(sent.data.result.risk)) return;

    logger.warn(
      { ...log, issues: error.issues },
      'Ignored a risk the run reported that is not valid',
    );
  }

  private isMissing(value: unknown): boolean {
    const missing: boolean = value === undefined;

    return missing;
  }

  private toFailed(report: RunReport, reason: string): RunReport {
    const failed: RunReport = { ...report, status: 'failed', reason };

    return failed;
  }

  private isSucceeded(report: RunReport): boolean {
    const succeeded: boolean = report.status === 'succeeded';

    return succeeded;
  }
}
