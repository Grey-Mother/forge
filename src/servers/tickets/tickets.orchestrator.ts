import { PipelineAction, PipelineInput, PipelineState, PipelineTicket } from './tickets.types';
import { isEnded, reviewOutputSchema, riskOutputSchema, RISK_LEVELS } from './tickets.types';
import { codeOutputSchema, CodeOutput, ReviewOutput, RiskOutput } from './tickets.types';
import { RequestedRun, Recorded, ReviewVerdict, Run, RunReport } from './tickets.types';
import { DecidedGate, DecideGateInput, Gate, GateDecidedInput } from './tickets.types';
import { Applied, CheckedReport, CreateTicketInput, Cutoffs } from './tickets.types';
import { RunEndedInput, StationRecord, Ticket } from './tickets.types';
import { ReportedPullRequest, Risk, RiskLevel } from './tickets.types';
import { Headers, RunReasons, Runs } from '../../helpers/constants';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { STATION_AGENT_TYPES, Transition } from './tickets.types';
import { isAgentStation, transition } from './tickets.transition';
import { RequestContext } from '../../middlewares/context';
import { TicketsService } from './tickets.service';
import { EndedRunStatus } from './tickets.types';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { OverdueRun } from './tickets.types';
import { ZodSafeParseResult } from 'zod';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

/**
 * The only code that moves a ticket past ready. Each change runs in one transaction with the ticket
 * row locked: it records the change, asks `transition` for the next step and writes the ticket, run
 * and gate rows. station.requested is published after the commit, so nothing is called from inside
 * the transaction. A publish that fails leaves the run requested: the timeout sweep fails it and
 * the normal retry follows.
 */
export class TicketsOrchestrator {
  readonly shutdownPriority: number = 1;

  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  private closing: boolean = false;

  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly ticketsService: TicketsService,
  ) {}

  async create(ctx: Context, input: CreateTicketInput): Promise<Ticket> {
    const context: RequestContext = ctx.context;
    const userId: string = ctx.get(Headers.X_USER_ID);

    const applied: Applied = await this.ticketsModel.transaction(async (model) => {
      const created: PipelineTicket = await model.create(input, userId);

      return this.apply(model, context, created, { type: 'created' });
    });

    await this.publish(context, applied);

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

    if (recorded.applied) await this.publish(context, recorded.applied);

    return recorded;
  }

  /**
   * Decides an open gate and moves its ticket on, in one transaction under the ticket's lock, so the
   * gate closes with the move or not at all. Only the ticket's open gate can be decided: a gate
   * decided since, also by a request at the same time, is 409.
   */
  async decideGate(ctx: Context, input: DecideGateInput): Promise<Gate> {
    const context: RequestContext = ctx.context;
    const gateId: string = ctx.params.id;
    const userId: string = ctx.get(Headers.X_USER_ID);

    const decided: DecidedGate = await this.ticketsModel.transaction(async (model) => {
      const ticket: PipelineTicket = await this.lockGateTicket(model, gateId);
      const gate: Gate = await model.decideGate(gateId, input, userId);
      const decision: GateDecidedInput = {
        type: 'gate_decided',
        kind: gate.kind,
        decision: input.status,
      };
      const applied: Applied = await this.apply(model, context, ticket, decision);

      return { gate, applied };
    });

    await this.publish(context, decided.applied);

    return decided.gate;
  }

  /**
   * Fails every run that is still requested or running past its timeout, as if its pod had
   * reported failed, so the normal retry rules apply. Safe to run on several replicas at once.
   * Stops between runs once the orchestrator is closing.
   */
  async sweep(): Promise<void> {
    const now: number = Date.now();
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
        logger.error({ err, context, run_id: run.id }, 'Failed to time out a run');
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
      logger.error({ err }, 'Run timeout sweep failed');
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

    if (recorded?.applied) await this.publish(context, recorded.applied);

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

    if (this.isIgnored(ticket, run, reported, log))
      return { run: this.toRecord(run), changed: false };

    const checked: CheckedReport = this.checkReport(run, reported, log);
    const { report, verdicts }: CheckedReport = checked;
    const updated: Run = await model.updateRun(run.id, report);
    const recorded: Recorded = { run: this.toRecord(updated), changed: true };
    const { status } = report;

    // NOTE: a run still going when its ticket was merged ends on the run row; the ticket stays done
    if (!isEnded(status) || this.isDone(ticket)) return recorded;

    const withRun: PipelineTicket = this.withRun(ticket, updated);
    const current: PipelineTicket = await this.saveOutput(model, withRun, updated, checked);
    const input: RunEndedInput = {
      type: 'run_ended',
      station: run.name,
      status: countsAs ?? status,
      failures: this.countFailures(current.stations, updated),
      verdicts,
    };
    const applied: Applied = await this.apply(model, context, current, input, report.reason);

    return { ...recorded, applied };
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
    return ticket.status === 'done';
  }

  // NOTE: the gate's ticket, locked, while the gate is still the one it waits at
  private async lockGateTicket(model: TicketsModel, gateId: string): Promise<PipelineTicket> {
    const gate: Gate | undefined = await model.getGate(gateId);

    if (!gate) throw new NotFoundError(`Gate '${gateId}' does not exist`);

    const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(gate.ticket_id, false);

    // NOTE: the ticket was deleted since the gate was read, and its gates with it
    if (!ticket) throw new NotFoundError(`Gate '${gateId}' does not exist`);

    if (!this.isOpenGate(ticket, gateId))
      throw new ConflictError(`Gate '${gateId}' was already decided`);

    return ticket;
  }

  private isOpenGate(ticket: PipelineTicket, gateId: string): boolean {
    return ticket.gate?.id === gateId;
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

    const requested: RequestedRun[] = await this.performAll(model, ticket, next.actions, log);
    const runs: Run[] = [...ticket.stations, ...requested];
    const updated: Ticket = await model.updateState(ticket.id, next.state, runs);

    this.logMove(log, ticket, next);

    return { ticket: updated, requested };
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
    log: object,
  ): Promise<RequestedRun[]> {
    const requested: RequestedRun[] = [];

    // NOTE: sequential on purpose: the rows are written on the transaction's one connection
    for (const action of actions) {
      const run: RequestedRun | undefined = await this.perform(model, ticket, action, log);

      if (run) requested.push(run);
    }

    return requested;
  }

  // NOTE: answers the run an action requested, if it requested one
  private async perform(
    model: TicketsModel,
    ticket: PipelineTicket,
    action: PipelineAction,
    log: object,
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
      case 'merge':
        // TODO: merge the run's pull requests through GitHub, whose merge hook then moves the ticket to done
        logger.warn(log, 'Ticket waits for merge (GM-025)');

        return undefined;
      case 'close_pull_requests':
        // TODO: close the run's unmerged pull requests on GitHub after the commit (GM-025)
        logger.warn(log, 'Pull requests left open (GM-025)');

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
  private logFields(context: RequestContext, ticket: PipelineTicket) {
    const fields = { context, ticket_id: ticket.id, ticket_key: ticket.key };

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
    ticket: PipelineTicket,
    run: Run,
    { pullRequests, risk }: CheckedReport,
  ): Promise<PipelineTicket> {
    if (pullRequests) await model.upsertPullRequests(ticket.id, run.id, pullRequests);

    const current: PipelineTicket = await this.raiseRisk(model, ticket, risk);

    return current;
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
  private checkReport(run: Run, reported: RunReport, log: object): CheckedReport {
    const checked: CheckedReport = this.checkOutput(run, reported, log);
    const risk: Risk | undefined = this.readRisk(run, checked.report);
    const withRisk: CheckedReport = { ...checked, ...(risk && { risk }) };

    return withRisk;
  }

  /**
   * A succeeded code run must list its pull requests and a succeeded review run carry a verdict.
   * One that does not is recorded as failed with its output kept, so the normal retry rules apply
   * and the cause stays on the run.
   */
  private checkOutput(run: Run, report: RunReport, log: object): CheckedReport {
    if (!this.isSucceeded(report)) return { report };

    switch (run.name) {
      case 'build':
        return this.checkCode(report, log);
      case 'review':
        return this.checkReview(report, log);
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

  private checkCode(report: RunReport, log: object): CheckedReport {
    const parsed: ZodSafeParseResult<CodeOutput> = codeOutputSchema.safeParse(report.output);
    const pullRequests: ReportedPullRequest[] = parsed.success
      ? parsed.data.result.pull_requests
      : [];

    if (!this.isEmpty(pullRequests)) return { report, pullRequests };

    logger.warn(log, 'A succeeded code run has no pull requests; recording it as failed');

    return { report: this.toFailed(report, RunReasons.INVALID_CODE_OUTPUT) };
  }

  private checkReview(report: RunReport, log: object): CheckedReport {
    const parsed: ZodSafeParseResult<ReviewOutput> = reviewOutputSchema.safeParse(report.output);
    const verdicts: ReviewVerdict[] = parsed.success
      ? parsed.data.result.reviews.map(({ verdict }) => verdict)
      : [];

    if (!this.isEmpty(verdicts)) return { report, verdicts };

    logger.warn(log, 'A succeeded review run has no verdicts; recording it as failed');

    return { report: this.toFailed(report, RunReasons.INVALID_REVIEW_OUTPUT) };
  }

  // NOTE: optional: a missing or invalid risk is ignored and never fails the run
  private readRisk(run: Run, report: RunReport): Risk | undefined {
    const parsed: ZodSafeParseResult<RiskOutput> = riskOutputSchema.safeParse(report.output);

    if (!this.isSucceeded(report) || !parsed.success || !isAgentStation(run.name)) return undefined;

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
    return report.status === 'succeeded';
  }

  private isEmpty(items: readonly unknown[]): boolean {
    return items.length === 0;
  }
}
