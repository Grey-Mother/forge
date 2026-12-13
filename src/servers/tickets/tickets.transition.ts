import { GATE_STATIONS, STATION_AGENT_TYPES, GateDecision, ReviewVerdict } from './tickets.types';
import { PipelineInput, PipelineState, RiskPipeline, RunEndedInput } from './tickets.types';
import { AgentStation, GateDecidedInput, PipelineAction, Station } from './tickets.types';
import { PipelineDefaults, RiskLevel, TicketStatus, Transition } from './tickets.types';
import { GateKind } from './tickets.types';

// NOTE: built-in pipeline defaults, until config_versions exists
export const PIPELINE_DEFAULTS: PipelineDefaults = {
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

/** The steps the pipeline takes for a risk level; no risk counts as UNSET_RISK. */
export function pipelineOf(risk?: RiskLevel): RiskPipeline {
  const pipeline: RiskPipeline = PIPELINE_DEFAULTS.RISKS[risk ?? PIPELINE_DEFAULTS.UNSET_RISK];

  return pipeline;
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
    case 'merge_failed':
      return onMergeFailed(state);
    default: {
      const unhandled: never = input;

      return unhandled;
    }
  }
}

export function isAgentStation(station: Station): station is AgentStation {
  const runsAgent: boolean = station in STATION_AGENT_TYPES;

  return runsAgent;
}

function requestRun(state: PipelineState, station: AgentStation): Transition {
  return {
    state: { ...state, status: 'in_progress', station },
    actions: [{ type: 'request_run', station }],
  };
}

function wait(state: PipelineState, gate?: GateKind): Transition {
  const actions: PipelineAction[] = gate ? [{ type: 'open_gate', kind: gate }] : [];

  return { state: { ...state, status: 'waiting' }, actions };
}

function end(state: PipelineState, status: TicketStatus): Transition {
  return { state: { ...state, status }, actions: [] };
}

function merge(state: PipelineState): Transition {
  return { state: { ...state, status: 'in_progress' }, actions: [{ type: 'merge' }] };
}

// NOTE: a merged ticket is done at deploy; rollout tracking comes later
function done(state: PipelineState): Transition {
  return { state: { ...state, status: 'done', station: 'deploy' }, actions: [] };
}

function cancelAndClosePullRequests(state: PipelineState): Transition {
  return { state: { ...state, status: 'cancelled' }, actions: [{ type: 'close_pull_requests' }] };
}

export function isInProgress(status: TicketStatus): boolean {
  const inProgress: boolean = status === 'in_progress';

  return inProgress;
}

function isWaiting(status: TicketStatus): boolean {
  const waiting: boolean = status === 'waiting';

  return waiting;
}

export function isReview(station: Station): boolean {
  const review: boolean = station === 'review';

  return review;
}

function onCreated(state: PipelineState): Transition | undefined {
  const isNew: boolean = state.status === 'ready' && state.station === 'intake';

  if (!isNew) return undefined;

  const { skipPlan }: RiskPipeline = pipelineOf(state.risk);
  const first: AgentStation = skipPlan ? 'build' : 'plan';

  return requestRun(state, first);
}

function onRunEnded(state: PipelineState, input: RunEndedInput): Transition | undefined {
  const { station } = input;
  const isCurrentRun: boolean = state.status === 'in_progress' && state.station === station;

  if (!isCurrentRun || !isAgentStation(station)) return undefined;

  const succeeded: boolean = input.status === 'succeeded';

  if (!succeeded) return onRunNotSucceeded(state, station, input);

  switch (station) {
    case 'plan':
      return onPlanned(state);
    case 'build':
      return requestRun(state, 'review');
    case 'review':
      return onReviewed(state, input.verdicts ?? []);
    default: {
      const unhandled: never = station;

      return unhandled;
    }
  }
}

function onPlanned(state: PipelineState): Transition {
  const { planApproval }: RiskPipeline = pipelineOf(state.risk);

  if (planApproval) return wait(state, 'plan_approval');

  return requestRun(state, 'build');
}

/**
 * Retries once. After that a plan that failed fails the ticket; anything else waits for a person.
 */
function onRunNotSucceeded(
  state: PipelineState,
  station: AgentStation,
  { status, failures }: RunEndedInput,
): Transition {
  const canRetry: boolean = failures < PIPELINE_DEFAULTS.MAX_ATTEMPTS;

  if (canRetry) return requestRun(state, station);

  const planFailed: boolean = station === 'plan' && status === 'failed';

  if (planFailed) return end(state, 'failed');

  return wait(state);
}

/**
 * Approved only when every pull request's verdict is approve; comment counts as changes requested.
 * There are no automatic fix rounds yet, so changes requested waits for a person.
 */
function onReviewed(state: PipelineState, verdicts: readonly ReviewVerdict[]): Transition {
  const approved: boolean = verdicts.length > 0 && verdicts.every((v) => v === 'approve');

  if (!approved) return wait(state);

  const { codeReview }: RiskPipeline = pipelineOf(state.risk);

  if (codeReview) return wait(state, 'code_review');

  return merge(state);
}

function onGateDecided(state: PipelineState, input: GateDecidedInput): Transition | undefined {
  const { kind, decision } = input;
  const isWaitingAtGate: boolean =
    state.status === 'waiting' && state.station === GATE_STATIONS[kind];

  if (!isWaitingAtGate) return undefined;

  switch (kind) {
    case 'plan_approval':
      return onPlanDecided(state, decision);
    case 'code_review':
      return onCodeReviewDecided(state, decision);
    default: {
      const unhandled: never = kind;

      return unhandled;
    }
  }
}

function onPlanDecided(state: PipelineState, decision: GateDecision): Transition {
  switch (decision) {
    case 'approved':
      return requestRun(state, 'build');
    case 'changes_requested':
      return requestRun(state, 'plan');
    case 'rejected':
      return end(state, 'cancelled');
    default: {
      const unhandled: never = decision;

      return unhandled;
    }
  }
}

// NOTE: changes requested on code review keeps waiting until fix rounds exist
function onCodeReviewDecided(state: PipelineState, decision: GateDecision): Transition {
  switch (decision) {
    case 'approved':
      return merge(state);
    case 'changes_requested':
      return wait(state);
    case 'rejected':
      return cancelAndClosePullRequests(state);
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
function onMerged(state: PipelineState): Transition | undefined {
  const isAtReview: boolean =
    isReview(state.station) && (isInProgress(state.status) || isWaiting(state.status));

  if (!isAtReview) return undefined;

  return done(state);
}

// NOTE: a code_review gate, on R0 too, lets a person retry the merge, reject it or merge by hand
function onMergeFailed(state: PipelineState): Transition | undefined {
  const isMerging: boolean = isReview(state.station) && isInProgress(state.status);

  if (!isMerging) return undefined;

  return wait(state, 'code_review');
}
