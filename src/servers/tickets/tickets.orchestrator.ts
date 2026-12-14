import {
  reportedArtifactsSchema,
  ReportedPullRequest,
  CreateTicketInput,
  MergedPullRequest,
  ReportedArtifacts,
  DecideGateInput,
  PipelineTicket,
  EndedRunStatus,
  CheckedReport,
  RunEndedInput,
  RunReportBody,
  RunResource,
  RunArtifact,
  RISK_LEVELS,
  RunOutcome,
  OverdueRun,
  RunReport,
  RiskLevel,
  LogFields,
  Recorded,
  EndedRun,
  Applied,
  isEnded,
  Cutoffs,
  Ticket,
  Gate,
  Risk,
  Run,
} from './tickets.types';
import { isDocument, isEmpty, stripNul, stripNulFromDocument } from '../../helpers/utils';
import { BadRequestError, NotFoundError, toLoggable } from '../../helpers/errors';
import { PullRequestRow } from '../../integrations/postgres/postgres.types';
import { Headers, RunReasons, Runs } from '../../helpers/constants';
import { CreateArtifactInput } from '../artifacts/artifacts.types';
import { apply, isDone, logFields } from './tickets.pipeline';
import { RequestContext } from '../../middlewares/context';
import { TicketsGitHubHook } from './tickets.github-hook';
import { checkReport } from './tickets.run-output';
import { TicketsService } from './tickets.service';
import { TicketsMerges } from './tickets.merges';
import { TicketsModel } from './tickets.model';
import { TicketsGates } from './tickets.gates';
import { logger } from '../../helpers/logger';
import { ZodSafeParseResult } from 'zod';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

/**
 * The only code that moves a ticket past ready. Each change runs in one transaction with the ticket
 * row locked: it records the change, asks `transition` for the next step and writes the ticket, run
 * and gate rows. station.requested is published, and GitHub called, after the commit, so nothing is
 * called from inside the transaction. A publish that fails leaves the run requested: the timeout
 * sweep fails it and the normal retry follows. A merge cut short leaves the ticket merge-pending:
 * the sweep merges it again. This file holds the run lifecycle; tickets.pipeline.ts makes the
 * move itself.
 */
export class TicketsOrchestrator {
  readonly shutdownPriority: number = 1;

  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  private closing: boolean = false;

  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly ticketsService: TicketsService,
    private readonly merges: TicketsMerges,
    private readonly gates: TicketsGates,
    private readonly hook: TicketsGitHubHook,
  ) {}

  async create(ctx: Context, input: CreateTicketInput): Promise<Ticket> {
    const context: RequestContext = ctx.context;
    const userId: string = ctx.get(Headers.X_USER_ID);

    const applied: Applied = await this.ticketsModel.transaction(async (model) => {
      const created: PipelineTicket = await model.create(input, userId);

      return apply(model, context, created, { type: 'created' });
    });

    await this.merges.afterCommit(context, applied);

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

      return this.record(model, context, ticket, run, report, artifacts);
    });

    if (recorded.applied) await this.merges.afterCommit(context, recorded.applied);

    return recorded;
  }

  // NOTE: gates and the GitHub hook live in TicketsGates and TicketsGitHubHook; these keep the API
  async decideGate(ctx: Context, input: DecideGateInput): Promise<Gate> {
    const gate: Gate = await this.gates.decideGate(ctx, input);

    return gate;
  }

  async mergedOnGitHub(context: RequestContext, merged: MergedPullRequest): Promise<void> {
    await this.hook.mergedOnGitHub(context, merged);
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
    await this.merges.sweepMerges(mergeCutoff, (): boolean => this.closing);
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

      return this.record(model, context, ticket, run, report, [], 'incomplete');
    });

    if (recorded?.applied) await this.merges.afterCommit(context, recorded.applied);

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
      ...logFields(context, ticket),
      run_id: run.id,
      stored: run.status,
      reported: reported.status,
    };

    if (this.isIgnored(ticket, run, reported, log)) {
      const ignored: Recorded = await this.ignore(model, ticket, run);

      return ignored;
    }

    const withIds: RunReport = await this.saveArtifacts(model, ticket, reported, artifacts);
    const checked: CheckedReport = await checkReport(model, ticket, run, withIds, log);
    const updated: Run = await model.updateRun(run.id, checked.report);
    const resource: RunResource = this.toResource(ticket.id, updated, checked.report);
    const recorded: Recorded = { run: resource, changed: true };
    const { status } = checked.report;

    // NOTE: a run still going when its ticket was merged ends on the run row; the ticket stays done
    if (!isEnded(status) || isDone(ticket)) return recorded;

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
    const saved: RunArtifact[] = await this.ticketsService.saveRunArtifacts(
      model,
      ticket.id,
      artifacts,
    );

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
    const log: LogFields = logFields(context, ticket);
    const withRun: PipelineTicket = this.withRun(ticket, run);
    const current: PipelineTicket = await this.saveOutput(model, log, withRun, run, checked);
    const input: RunEndedInput = {
      type: 'run_ended',
      station: run.name,
      status,
      failures: this.countFailures(current.stations, run),
      verdicts: checked.verdicts,
    };

    const applied: Applied = await apply(model, context, current, input, checked.report.reason);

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
