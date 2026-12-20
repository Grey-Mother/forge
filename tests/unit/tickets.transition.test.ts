import { PipelineInput, PipelineState, Transition } from '../../src/servers/tickets/tickets.types';
import { AgentStation, GateKind, RiskLevel } from '../../src/servers/tickets/tickets.types';
import { PipelineTicket, ReviewVerdict } from '../../src/servers/tickets/tickets.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { GitHubClient } from '../../src/integrations/github/github.client';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { buildPipeline, buildPipelineTicket } from '../utils/builders';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { vi } from 'vitest';

// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({ env: {} }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// NOTE: transition is a private method of TicketsService; the cases call it as before
const service: TicketsService = new TicketsService(
  {} as TicketsModel,
  {} as ArtifactsModel,
  {} as KafkaProducer,
  {} as GitHubClient,
  buildPipeline(),
  {} as BudgetService,
);
const transition = (state: PipelineState, input: PipelineInput): Transition | undefined =>
  service['transition'](state, input);

const RISKS: (RiskLevel | undefined)[] = ['R0', 'R1', 'R2', 'R3', undefined];
const NOT_APPROVED: ReviewVerdict[][] = [
  ['approve', 'request_changes'],
  ['approve', 'comment'],
  ['comment'],
  [],
];

// NOTE: the state as the service reads it from a ticket; its copy is buildPipeline's unless a test stamps another
function at(
  station: PipelineState['station'],
  risk?: RiskLevel,
  status: PipelineState['status'] = 'in_progress',
  copy?: Pipeline,
): PipelineState {
  const ticket: PipelineTicket = buildPipelineTicket({
    station,
    status,
    ...(risk && { risk: { level: risk } }),
    ...(copy && { copy }),
  });

  const state: PipelineState = service['toState'](ticket);

  return state;
}

function requested(state: PipelineState, station: AgentStation): Transition {
  return {
    state: { ...state, status: 'in_progress', station },
    actions: [{ type: 'request_run', station }],
  };
}

function waiting(state: PipelineState, gate?: GateKind): Transition {
  return {
    state: { ...state, status: 'waiting' },
    actions: gate ? [{ type: 'open_gate', kind: gate }] : [],
  };
}

function merging(state: PipelineState): Transition {
  return { state: { ...state, status: 'in_progress' }, actions: [{ type: 'merge' }] };
}

function ended(state: PipelineState, status: PipelineState['status']): Transition {
  return { state: { ...state, status }, actions: [] };
}

function done(state: PipelineState): Transition {
  return { state: { ...state, status: 'done', station: 'deploy' }, actions: [] };
}

interface Row {
  name: string;
  state: PipelineState;
  input: PipelineInput;
  expected: Transition | undefined;
}

describe('When moving a ticket through the pipeline', function () {
  describe('When it is created', function () {
    const intake = (risk?: RiskLevel): PipelineState => at('intake', risk, 'ready');

    it.each<Row>([
      ...RISKS.map((risk) => ({
        name: `${risk ?? 'no risk'} goes to ${risk === 'R0' ? 'build' : 'plan'}`,
        state: intake(risk),
        input: { type: 'created' } as const,
        expected: requested(intake(risk), risk === 'R0' ? 'build' : 'plan'),
      })),
      {
        name: 'a ticket already in progress is refused',
        state: at('plan', 'R1'),
        input: { type: 'created' },
        expected: undefined,
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a plan run ends', function () {
    const plan = (risk?: RiskLevel): PipelineState => at('plan', risk);

    it.each<Row>([
      ...RISKS.map((risk) => {
        const gated: boolean = risk === 'R2' || risk === 'R3' || risk === undefined;

        return {
          name: `succeeded on ${risk ?? 'no risk'} ${gated ? 'opens plan_approval and waits' : 'requests build'}`,
          state: plan(risk),
          input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 } as const,
          expected: gated ? waiting(plan(risk), 'plan_approval') : requested(plan(risk), 'build'),
        };
      }),
      {
        name: 'a first incomplete retries plan',
        state: plan('R1'),
        input: { type: 'run_ended', station: 'plan', status: 'incomplete', failures: 1 },
        expected: requested(plan('R1'), 'plan'),
      },
      {
        name: 'a first failure retries plan',
        state: plan('R1'),
        input: { type: 'run_ended', station: 'plan', status: 'failed', failures: 1 },
        expected: requested(plan('R1'), 'plan'),
      },
      {
        name: 'a second incomplete waits for a person',
        state: plan('R1'),
        input: { type: 'run_ended', station: 'plan', status: 'incomplete', failures: 2 },
        expected: waiting(plan('R1')),
      },
      {
        name: 'a second failure fails the ticket',
        state: plan('R1'),
        input: { type: 'run_ended', station: 'plan', status: 'failed', failures: 2 },
        expected: ended(plan('R1'), 'failed'),
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a build run ends', function () {
    const build: PipelineState = at('build', 'R1');

    it.each<Row>([
      {
        name: 'succeeded requests review',
        state: build,
        input: { type: 'run_ended', station: 'build', status: 'succeeded', failures: 0 },
        expected: requested(build, 'review'),
      },
      ...(['incomplete', 'failed'] as const).flatMap((status) => [
        {
          name: `a first ${status} retries build`,
          state: build,
          input: { type: 'run_ended', station: 'build', status, failures: 1 } as const,
          expected: requested(build, 'build'),
        },
        {
          name: `a second ${status} waits for a person`,
          state: build,
          input: { type: 'run_ended', station: 'build', status, failures: 2 } as const,
          expected: waiting(build),
        },
      ]),
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a review run ends', function () {
    const review = (risk?: RiskLevel): PipelineState => at('review', risk);

    it.each<Row>([
      ...RISKS.map((risk) => ({
        name: `every PR approved on ${risk ?? 'no risk'} ${risk === 'R0' ? 'merges' : 'opens code_review and waits'}`,
        state: review(risk),
        input: {
          type: 'run_ended',
          station: 'review',
          status: 'succeeded',
          failures: 0,
          verdicts: ['approve', 'approve'],
        } as const,
        expected: risk === 'R0' ? merging(review(risk)) : waiting(review(risk), 'code_review'),
      })),
      ...NOT_APPROVED.map((verdicts) => ({
        name: `verdicts [${verdicts.join(', ')}] on R0 count as changes requested and wait`,
        state: review('R0'),
        input: {
          type: 'run_ended',
          station: 'review',
          status: 'succeeded',
          failures: 0,
          verdicts,
        } as const,
        expected: waiting(review('R0')),
      })),
      ...(['incomplete', 'failed'] as const).flatMap((status) => [
        {
          name: `a first ${status} retries review`,
          state: review('R1'),
          input: { type: 'run_ended', station: 'review', status, failures: 1 } as const,
          expected: requested(review('R1'), 'review'),
        },
        {
          name: `a second ${status} waits for a person`,
          state: review('R1'),
          input: { type: 'run_ended', station: 'review', status, failures: 2 } as const,
          expected: waiting(review('R1')),
        },
      ]),
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a run ends on a ticket that cannot take it', function () {
    it.each<Row>([
      {
        name: 'a run of another station',
        state: at('build', 'R1'),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: undefined,
      },
      {
        name: 'a ticket that is waiting',
        state: at('plan', 'R2', 'waiting'),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: undefined,
      },
      {
        name: 'a ticket that is done',
        state: at('review', 'R0', 'done'),
        input: { type: 'run_ended', station: 'review', status: 'failed', failures: 1 },
        expected: undefined,
      },
      {
        name: 'a station no agent runs',
        state: at('deploy', 'R1'),
        input: { type: 'run_ended', station: 'deploy', status: 'failed', failures: 1 },
        expected: undefined,
      },
    ])('should refuse $name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a person decides a gate', function () {
    const planGate: PipelineState = at('plan', 'R2', 'waiting');
    const reviewGate: PipelineState = at('review', 'R1', 'waiting');

    it.each<Row>([
      {
        name: 'an approved plan requests build',
        state: planGate,
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'approved' },
        expected: requested(planGate, 'build'),
      },
      {
        name: 'a plan with changes requested requests plan again',
        state: planGate,
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'changes_requested' },
        expected: requested(planGate, 'plan'),
      },
      {
        name: 'a rejected plan cancels the ticket',
        state: planGate,
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'rejected' },
        expected: ended(planGate, 'cancelled'),
      },
      {
        name: 'an approved code review merges',
        state: reviewGate,
        input: { type: 'gate_decided', kind: 'code_review', decision: 'approved' },
        expected: merging(reviewGate),
      },
      ...RISKS.map((risk) => ({
        name: `a code review with changes requested on ${risk ?? 'no risk'} requests a fix build`,
        state: at('review', risk, 'waiting'),
        input: {
          type: 'gate_decided',
          kind: 'code_review',
          decision: 'changes_requested',
        } as const,
        expected: requested(at('review', risk, 'waiting'), 'build'),
      })),
      {
        name: 'a rejected code review cancels the ticket and closes its pull requests',
        state: reviewGate,
        input: { type: 'gate_decided', kind: 'code_review', decision: 'rejected' },
        expected: {
          state: { ...reviewGate, status: 'cancelled' },
          actions: [{ type: 'close_pull_requests' }],
        },
      },
      {
        name: 'a plan approval on a ticket at review is refused',
        state: reviewGate,
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'approved' },
        expected: undefined,
      },
      {
        name: 'a decision on a ticket that is not waiting is refused',
        state: at('plan', 'R2'),
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'approved' },
        expected: undefined,
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When the pull requests are merged', function () {
    it.each<Row>([
      {
        name: 'a ticket in progress at review (merge pending, or a review run still open) is done at deploy',
        state: at('review', 'R0'),
        input: { type: 'merged' },
        expected: done(at('review', 'R0')),
      },
      {
        name: 'a ticket waiting at review is done at deploy',
        state: at('review', 'R1', 'waiting'),
        input: { type: 'merged' },
        expected: done(at('review', 'R1', 'waiting')),
      },
      {
        name: 'a ticket in progress at build (a fix round) is done at deploy',
        state: at('build', 'R1'),
        input: { type: 'merged' },
        expected: done(at('build', 'R1')),
      },
      {
        name: 'a ticket waiting at build (a fix run that failed twice) is done at deploy',
        state: at('build', 'R1', 'waiting'),
        input: { type: 'merged' },
        expected: done(at('build', 'R1', 'waiting')),
      },
      {
        name: 'a ticket in progress at plan is refused',
        state: at('plan', 'R1'),
        input: { type: 'merged' },
        expected: undefined,
      },
      {
        name: 'a ticket waiting at plan is refused',
        state: at('plan', 'R2', 'waiting'),
        input: { type: 'merged' },
        expected: undefined,
      },
      {
        name: 'a ticket that is done is refused',
        state: at('deploy', 'R0', 'done'),
        input: { type: 'merged' },
        expected: undefined,
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a person cancels it', function () {
    const cancelled = (state: PipelineState): Transition => ({
      state: { ...state, status: 'cancelled' },
      actions: [{ type: 'close_pull_requests' }],
    });

    it.each<Row>([
      ...(
        [
          { status: 'ready', station: 'intake' },
          { status: 'in_progress', station: 'plan' },
          { status: 'waiting', station: 'plan' },
          { status: 'in_progress', station: 'build' },
          { status: 'in_progress', station: 'review' },
          { status: 'waiting', station: 'review' },
          { status: 'failed', station: 'plan' },
          { status: 'rolled_back', station: 'deploy' },
        ] as const
      ).map(({ status, station }) => ({
        name: `a ticket ${status} at ${station} is cancelled and its pull requests closed`,
        state: at(station, 'R1', status),
        input: { type: 'cancelled' } as const,
        expected: cancelled(at(station, 'R1', status)),
      })),
      {
        name: 'a ticket that is done is refused',
        state: at('deploy', 'R1', 'done'),
        input: { type: 'cancelled' },
        expected: undefined,
      },
      {
        name: 'a ticket already cancelled is refused',
        state: at('plan', 'R1', 'cancelled'),
        input: { type: 'cancelled' },
        expected: undefined,
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When the merge fails', function () {
    it.each<Row>([
      ...RISKS.map((risk) => ({
        name: `a ticket in progress at review on ${risk ?? 'no risk'} opens code_review and waits`,
        state: at('review', risk),
        input: { type: 'merge_failed' } as const,
        expected: waiting(at('review', risk), 'code_review'),
      })),
      {
        name: 'a ticket waiting at review is refused',
        state: at('review', 'R1', 'waiting'),
        input: { type: 'merge_failed' },
        expected: undefined,
      },
      {
        name: 'a ticket that is done is refused',
        state: at('deploy', 'R0', 'done'),
        input: { type: 'merge_failed' },
        expected: undefined,
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When reading the state of a ticket', function () {
    it.each([
      { risk: 'R0', pipeline: { skipPlan: true, planApproval: false, codeReview: false } },
      { risk: 'R1', pipeline: { skipPlan: false, planApproval: false, codeReview: true } },
      { risk: 'R2', pipeline: { skipPlan: false, planApproval: true, codeReview: true } },
      { risk: 'R3', pipeline: { skipPlan: false, planApproval: true, codeReview: true } },
    ] as const)(
      "should carry what the ticket's copy turns on for $risk",
      function ({ risk, pipeline }) {
        const expected: PipelineState = {
          status: 'in_progress',
          station: 'plan',
          risk,
          pipeline,
          maxAttempts: 2,
        };

        expect(at('plan', risk)).toEqual(expected);
      },
    );

    it("should count no risk as R3 of the ticket's copy", function () {
      const expected: PipelineState = {
        status: 'in_progress',
        station: 'plan',
        pipeline: { skipPlan: false, planApproval: true, codeReview: true },
        maxAttempts: 2,
      };

      expect(at('plan')).toEqual(expected);
    });

    it("should carry the ticket's own copy, not the loaded pipeline", function () {
      const copy: Pipeline = buildPipeline({
        defaults: { max_attempts: 4, max_rounds: 2 },
        risks: {
          R0: { gates: [] },
          R1: { skip: ['plan'], gates: ['plan_approval'] },
          R2: { gates: [] },
          R3: { gates: [] },
        },
      });

      const expected: PipelineState = {
        status: 'in_progress',
        station: 'build',
        risk: 'R1',
        pipeline: { skipPlan: true, planApproval: true, codeReview: false },
        maxAttempts: 4,
      };

      expect(at('build', 'R1', 'in_progress', copy)).toEqual(expected);
    });
  });

  describe("When the ticket's copy differs from the loaded pipeline", function () {
    const copy: Pipeline = buildPipeline({
      defaults: { max_attempts: 1, max_rounds: 2 },
      risks: {
        R0: { skip: ['plan'], gates: [] },
        R1: { gates: ['plan_approval', 'code_review'] },
        R2: { gates: [] },
        R3: { skip: ['plan'], gates: ['plan_approval', 'code_review'] },
      },
    });

    const own = (
      station: PipelineState['station'],
      risk: RiskLevel,
      status?: PipelineState['status'],
    ): PipelineState => at(station, risk, status, copy);

    it.each<Row>([
      {
        name: 'a succeeded plan on R1, which the copy gates, opens plan_approval and waits',
        state: own('plan', 'R1'),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: waiting(own('plan', 'R1'), 'plan_approval'),
      },
      {
        name: 'a succeeded plan on R2, which the copy does not gate, requests build',
        state: own('plan', 'R2'),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: requested(own('plan', 'R2'), 'build'),
      },
      {
        name: 'an approved review on R2, which the copy does not gate, merges',
        state: own('review', 'R2'),
        input: {
          type: 'run_ended',
          station: 'review',
          status: 'succeeded',
          failures: 0,
          verdicts: ['approve'],
        },
        expected: merging(own('review', 'R2')),
      },
      {
        name: 'a new R3 ticket, whose copy skips plan, goes to build',
        state: own('intake', 'R3', 'ready'),
        input: { type: 'created' },
        expected: requested(own('intake', 'R3', 'ready'), 'build'),
      },
      {
        name: 'a first failed plan is not retried when the copy allows one attempt, and fails the ticket',
        state: own('plan', 'R1'),
        input: { type: 'run_ended', station: 'plan', status: 'failed', failures: 1 },
        expected: ended(own('plan', 'R1'), 'failed'),
      },
      {
        name: 'a first incomplete build is not retried when the copy allows one attempt, and waits',
        state: own('build', 'R1'),
        input: { type: 'run_ended', station: 'build', status: 'incomplete', failures: 1 },
        expected: waiting(own('build', 'R1')),
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });
});
