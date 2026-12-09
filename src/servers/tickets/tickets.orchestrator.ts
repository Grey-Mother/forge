import {
  AgentStation,
  CreateTicketInput,
  ENDED_RUN_STATUSES,
  EndedRunStatus,
  GateKind,
  GateStatus,
  ReviewVerdict,
  RiskLevel,
  RunReport,
  RunStatus,
  STATION_AGENT_TYPES,
  Station,
  StationRecord,
  Ticket,
  TicketStatus,
  reviewOutputSchema,
} from './tickets.types';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { RequestContext } from '../../middlewares/context';
import { OverdueRun, TicketsModel } from './tickets.model';
import { StationRow } from '../../integrations/postgres/postgres.types';
import { TicketsService } from './tickets.service';
import { Headers } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';

export interface PipelineDefaults {
  MAX_ATTEMPTS: number;
  UNSET_RISK: RiskLevel;
  SKIP_PLAN: readonly RiskLevel[];
  PLAN_APPROVAL: readonly RiskLevel[];
  CODE_REVIEW: readonly RiskLevel[];
}

// NOTE: built-in pipeline defaults, until config_versions exists.
export const PIPELINE_DEFAULTS: PipelineDefaults = {
  // A run and one retry.
  MAX_ATTEMPTS: 2,
  // A ticket whose risk has not been assessed yet gets the most careful pipeline.
  UNSET_RISK: 'R3',
  SKIP_PLAN: ['R0'],
  PLAN_APPROVAL: ['R2', 'R3'],
  CODE_REVIEW: ['R1', 'R2', 'R3'],
};

export interface PipelineState {
  status: TicketStatus;
  station: Station;
  risk?: RiskLevel;
}

export type GateDecision = Exclude<GateStatus, 'open'>;

export type PipelineInput =
  | { type: 'created' }
  // failures: the station's unsuccessful runs in a row, this one included
  | {
      type: 'run_ended';
      station: Station;
      status: EndedRunStatus;
      failures: number;
      verdicts?: readonly ReviewVerdict[];
    }
  | { type: 'gate_decided'; kind: GateKind; decision: GateDecision }
  | { type: 'merged' };

export type PipelineAction =
  | { type: 'request_run'; station: AgentStation }
  | { type: 'open_gate'; kind: GateKind }
  | { type: 'merge' };

export interface Transition {
  state: PipelineState;
  actions: PipelineAction[];
}

/**
 * The pipeline's state machine: the ticket's state plus what happened gives its next state and
 * what to do. Pure, so it is tested as a table. Answers undefined for an input that does not fit
 * the state.
 */
export function transition(state: PipelineState, input: PipelineInput): Transition | undefined {
  switch (input.type) {
    case 'created':
      return onCreated(state);
    case 'run_ended':
      return onRunEnded(state, input);
    case 'gate_decided':
      return onGateDecided(state, input);
    case 'merged':
      return onMerged(state);
  }
}

function isAgentStation(station: Station): station is AgentStation {
  return station in STATION_AGENT_TYPES;
}

function riskOf(state: PipelineState): RiskLevel {
  return state.risk ?? PIPELINE_DEFAULTS.UNSET_RISK;
}

function requestRun(state: PipelineState, station: AgentStation): Transition {
  return {
    state: { ...state, status: 'in_progress', station },
    actions: [{ type: 'request_run', station }],
  };
}

function wait(state: PipelineState, gate?: GateKind): Transition {
  return {
    state: { ...state, status: 'waiting' },
    actions: gate ? [{ type: 'open_gate', kind: gate }] : [],
  };
}

function end(state: PipelineState, status: TicketStatus): Transition {
  return { state: { ...state, status }, actions: [] };
}

function merge(state: PipelineState): Transition {
  return { state: { ...state, status: 'in_progress' }, actions: [{ type: 'merge' }] };
}

function onCreated(state: PipelineState): Transition | undefined {
  if (state.status !== 'ready' || state.station !== 'intake') return undefined;

  const skipsPlan: boolean = PIPELINE_DEFAULTS.SKIP_PLAN.includes(riskOf(state));

  return requestRun(state, skipsPlan ? 'build' : 'plan');
}

function onRunEnded(
  state: PipelineState,
  input: Extract<PipelineInput, { type: 'run_ended' }>,
): Transition | undefined {
  const { station } = input;

  if (state.status !== 'in_progress' || state.station !== station || !isAgentStation(station))
    return undefined;

  if (input.status !== 'succeeded') return onRunNotSucceeded(state, station, input);

  switch (station) {
    case 'plan':
      return PIPELINE_DEFAULTS.PLAN_APPROVAL.includes(riskOf(state))
        ? wait(state, 'plan_approval')
        : requestRun(state, 'build');
    case 'build':
      return requestRun(state, 'review');
    case 'review':
      return onReviewed(state, input.verdicts ?? []);
  }
}

/**
 * Retries once. After that a plan that failed fails the ticket; anything else waits for a person.
 */
function onRunNotSucceeded(
  state: PipelineState,
  station: AgentStation,
  { status, failures }: Extract<PipelineInput, { type: 'run_ended' }>,
): Transition {
  if (failures < PIPELINE_DEFAULTS.MAX_ATTEMPTS) return requestRun(state, station);

  return station === 'plan' && status === 'failed' ? end(state, 'failed') : wait(state);
}

/**
 * Approved only when every pull request's verdict is approve; comment counts as changes requested.
 * There are no automatic fix rounds yet, so changes requested waits for a person.
 */
function onReviewed(state: PipelineState, verdicts: readonly ReviewVerdict[]): Transition {
  const approved: boolean = verdicts.length > 0 && verdicts.every((v) => v === 'approve');

  if (!approved) return wait(state);

  return PIPELINE_DEFAULTS.CODE_REVIEW.includes(riskOf(state))
    ? wait(state, 'code_review')
    : merge(state);
}

function onGateDecided(
  state: PipelineState,
  { kind, decision }: Extract<PipelineInput, { type: 'gate_decided' }>,
): Transition | undefined {
  const gateStation: Station = kind === 'plan_approval' ? 'plan' : 'review';

  if (state.status !== 'waiting' || state.station !== gateStation) return undefined;

  if (decision === 'rejected') return end(state, 'cancelled');

  if (kind === 'plan_approval') {
    return requestRun(state, decision === 'approved' ? 'build' : 'plan');
  }

  // NOTE: changes requested on code review keeps waiting until fix rounds exist.
  return decision === 'approved' ? merge(state) : wait(state);
}

function onMerged(state: PipelineState): Transition | undefined {
  if (state.status !== 'in_progress' || state.station !== 'review') return undefined;

  return end(state, 'done');
}

interface Applied {
  ticket: Ticket;
  requested: StationRecord[];
}

export interface RunReported {
  run: StationRecord;
  // False when the report was a no-op: a repeat, an ended run or a cancelled ticket.
  changed: boolean;
}

interface Recorded extends RunReported {
  applied?: Applied;
}

// A report checked against the run's agent type, with the verdicts of a succeeded review.
interface CheckedReport {
  report: RunReport;
  verdicts?: ReviewVerdict[];
}

// Runs created (requested) or started (running) before these times are overdue.
interface Cutoffs {
  requested: number;
  running: number;
}

// What the sweep saw when it listed the run, checked again under the ticket lock.
interface Timeout {
  listed: string;
  cutoffs: Cutoffs;
}

/**
 * The only code that moves a ticket past ready. Each change runs in one transaction with the ticket
 * row locked: it records the change, asks `transition` for the next step and writes the ticket, run
 * and gate rows. station.requested is published after the commit, so nothing is called from inside
 * the transaction. A publish that fails leaves the run requested for the timeout sweep.
 */
export class TicketsOrchestrator {
  readonly shutdownPriority: number = 1;

  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;

  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly ticketsService: TicketsService,
  ) {}

  async create(context: RequestContext, input: CreateTicketInput, userId: string): Promise<Ticket> {
    const applied: Applied = await this.ticketsModel.transaction(async (model) => {
      const created: Ticket = await model.create(input, userId);

      return this.apply(model, context, created, { type: 'created' });
    });

    await this.publish(context, applied);

    return applied.ticket;
  }

  /**
   * Records a run's report. Only requested -> running -> ended moves change anything: the same
   * status again, a report on a run that already ended and a report for a cancelled ticket are
   * no-ops. An ended run moves the ticket on.
   */
  async reportRun(
    context: RequestContext,
    ticketId: string,
    runId: string,
    report: RunReport,
  ): Promise<RunReported> {
    const { run, changed }: Recorded = await this.record(context, ticketId, runId, report);

    return { run, changed };
  }

  /**
   * Fails every run that is still requested or running past its timeout, as if its pod had
   * reported failed, so the normal retry rules apply. Safe to run on several replicas at once.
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

    for (const { id, ticket_id, status } of overdue) {
      const context: RequestContext = { [Headers.X_REQUEST_ID]: randomUUID(), ticket_id };

      try {
        // Sequential on purpose: each run takes its ticket's lock.
        const { changed }: Recorded = await this.record(
          context,
          ticket_id,
          id,
          { status: 'failed', reason: 'timeout' },
          { listed: status, cutoffs },
        );

        if (changed) logger.warn({ context, run_id: id }, 'Failed a run that timed out');
      } catch (err) {
        logger.error({ err, context, run_id: id }, 'Failed to time out a run');
      }
    }
  }

  // Sweeps every RUN_SWEEP_INTERVAL ms, skipping a tick while the last sweep is still running.
  startSweep(): void {
    this.sweepTimer = setInterval((): void => {
      if (this.sweeping) return;

      this.sweeping = this.sweep()
        .catch((err: unknown): void => {
          logger.error({ err }, 'Run timeout sweep failed');
        })
        .finally((): void => {
          this.sweeping = undefined;
        });
    }, env.RUN_SWEEP_INTERVAL);
  }

  // Stops the sweep, and resolves once a sweep that is still running has finished.
  async close(): Promise<void> {
    clearInterval(this.sweepTimer);

    await this.sweeping;

    logger.info('Stopped the run timeout sweep');
  }

  /**
   * The flow, under the ticket lock: a sweep skips a run that moved or started since it was listed;
   * a repeat is a quiet no-op; a report on an ended run or a cancelled ticket is a logged no-op.
   * Otherwise the run is updated, and a run that ended moves the ticket on.
   */
  private async record(
    context: RequestContext,
    ticketId: string,
    runId: string,
    reported: RunReport,
    timeout?: Timeout,
  ): Promise<Recorded> {
    const recorded: Recorded = await this.ticketsModel.transaction(async (model) => {
      const ticket: Ticket | undefined = await model.getById(ticketId, { forUpdate: true });
      const run: StationRecord | undefined = ticket?.stations.find(({ id }) => id === runId);

      if (!ticket || !run) throw new NotFoundError(`Run '${runId}' does not exist`);

      const unchanged: Recorded = { run, changed: false };
      const log = {
        context,
        ticket_id: ticket.id,
        ticket_key: ticket.key,
        run_id: run.id,
        stored: run.status,
        reported: reported.status,
      };

      if (timeout && !(await this.isStillOverdue(model, runId, timeout))) return unchanged;

      if (run.status === reported.status) return unchanged;

      if (ticket.status === 'cancelled' || this.hasEnded(run.status)) {
        logger.warn(log, 'Ignored a report on a run that ended or a ticket that was cancelled');

        return unchanged;
      }

      const { report, verdicts }: CheckedReport = this.checkReport(run, reported, log);
      const updated: StationRecord = await model.updateRun(runId, report);

      if (report.status === 'running') return { run: updated, changed: true };

      const input: PipelineInput = {
        type: 'run_ended',
        station: run.name,
        status: report.status,
        failures: this.countFailures(ticket.stations, { ...run, status: report.status }),
        verdicts,
      };
      const applied: Applied = await this.apply(model, context, ticket, input, report.reason);

      return { run: updated, changed: true, applied };
    });

    if (recorded.applied) await this.publish(context, recorded.applied);

    return recorded;
  }

  // The run, read again under the lock, still has the status it was listed with and is still late.
  private async isStillOverdue(
    model: TicketsModel,
    runId: string,
    { listed, cutoffs }: Timeout,
  ): Promise<boolean> {
    const row: StationRow | undefined = await model.getRun(runId);

    if (!row || row.status !== listed) return false;

    return row.status === 'requested'
      ? row.created < cutoffs.requested
      : row.modified < cutoffs.running;
  }

  private async apply(
    model: TicketsModel,
    context: RequestContext,
    ticket: Ticket,
    input: PipelineInput,
    reason?: string,
  ): Promise<Applied> {
    const state: PipelineState = { status: ticket.status, station: ticket.station };
    if (ticket.risk) state.risk = ticket.risk.level;

    const next: Transition | undefined = transition(state, input);
    const log = { context, ticket_id: ticket.id, ticket_key: ticket.key, reason };

    if (!next) {
      logger.warn({ ...log, state, input }, 'Refused an input that does not fit');

      throw new ConflictError(
        `Ticket '${ticket.id}' is ${ticket.status} at ${ticket.station}; it cannot take ${input.type}`,
      );
    }

    const { status, station } = next.state;
    await model.updateState(ticket.id, { status, station });

    const requested: StationRecord[] = [];

    for (const action of next.actions) {
      if (action.type === 'request_run') {
        const attempt: number = this.nextAttempt(ticket.stations, action.station);
        requested.push(await model.createRun(ticket.id, action.station, attempt));
      } else if (action.type === 'open_gate') {
        await model.createGate(ticket.id, action.kind);
      }
      // TODO: perform the merge action: merge the run's pull requests through GitHub, whose merge
      // hook then moves the ticket to done.
    }

    const moved = {
      ...log,
      from: { status: ticket.status, station: ticket.station },
      to: { status, station },
      actions: next.actions,
    };
    const opensGate: boolean = next.actions.some(({ type }) => type === 'open_gate');

    if (status === 'failed' || (status === 'waiting' && !opensGate)) {
      logger.warn(moved, 'Ticket needs a person');
    } else {
      logger.info(moved, 'Ticket moved');
    }

    const updated: Ticket = (await model.getById(ticket.id)) as Ticket;

    return { ticket: updated, requested };
  }

  private async publish(context: RequestContext, { ticket, requested }: Applied): Promise<void> {
    for (const run of requested) {
      const station: AgentStation = run.name as AgentStation;

      try {
        await this.ticketsService.publishStationRequested(context, {
          run_id: run.id,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          station,
          agent_type: STATION_AGENT_TYPES[station],
          attempt: run.attempt,
          repositories: ticket.repositories,
        });
      } catch {
        // Logged by publishStationRequested. The run stays requested, so the sweep retries it.
      }
    }
  }

  private hasEnded(status: RunStatus): boolean {
    return (ENDED_RUN_STATUSES as readonly RunStatus[]).includes(status);
  }

  private nextAttempt(runs: StationRecord[], station: AgentStation): number {
    const attempts: number[] = runs.filter(({ name }) => name === station).map((r) => r.attempt);

    return Math.max(0, ...attempts) + 1;
  }

  // The station's unsuccessful runs in a row, counting back from the run that just ended.
  private countFailures(runs: StationRecord[], ended: StationRecord): number {
    // `ended` is the run with its new status; the others are as they were read.
    const history: StationRecord[] = runs
      .map((run) => (run.id === ended.id ? ended : run))
      .filter(({ name }) => name === ended.name)
      .toSorted((a, b) => b.attempt - a.attempt);
    const lastSuccess: number = history.findIndex(({ status }) => status === 'succeeded');

    return lastSuccess === -1 ? history.length : lastSuccess;
  }

  /**
   * A succeeded review run must carry at least one verdict. One that does not is recorded as
   * failed with its output kept, so the normal retry rules apply and the cause stays on the run.
   */
  private checkReport(run: StationRecord, report: RunReport, log: object): CheckedReport {
    if (run.name !== 'review' || report.status !== 'succeeded') return { report };

    const parsed = reviewOutputSchema.safeParse(report.output);
    const verdicts: ReviewVerdict[] = parsed.success
      ? parsed.data.result.reviews.map(({ verdict }) => verdict)
      : [];

    if (verdicts.length) return { report, verdicts };

    logger.warn(log, 'A succeeded review run has no verdicts; recording it as failed');

    const failed: RunReport = { ...report, status: 'failed', reason: 'invalid review output' };

    return { report: failed };
  }
}
