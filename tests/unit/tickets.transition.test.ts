import { PipelineInput, PipelineState, Transition } from '../../src/servers/tickets/tickets.types';
import { AgentStation, GateKind, RiskLevel } from '../../src/servers/tickets/tickets.types';
import { transition } from '../../src/servers/tickets/tickets.transition';
import { ReviewVerdict } from '../../src/servers/tickets/tickets.types';
import { vi } from 'vitest';

// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({ env: {} }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const RISKS: (RiskLevel | undefined)[] = ['R0', 'R1', 'R2', 'R3', undefined];
const NOT_APPROVED: ReviewVerdict[][] = [
  ['approve', 'request_changes'],
  ['approve', 'comment'],
  ['comment'],
  [],
];

function at(
  station: PipelineState['station'],
  risk?: RiskLevel,
  status: PipelineState['status'] = 'in_progress',
): PipelineState {
  return { status, station, ...(risk && { risk }) };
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
      ...[1, 2].flatMap((reviews) =>
        [['request_changes'], ['approve', 'request_changes']].map((verdicts) => ({
          name: `verdicts [${verdicts.join(', ')}] in review round ${reviews} go back to build to fix them`,
          state: review('R1'),
          input: {
            type: 'run_ended',
            station: 'review',
            status: 'succeeded',
            failures: 0,
            verdicts,
            reviews,
          } as PipelineInput,
          expected: requested(review('R1'), 'build'),
        })),
      ),
      {
        name: 'request_changes after the last fix round waits for a person',
        state: review('R1'),
        input: {
          type: 'run_ended',
          station: 'review',
          status: 'succeeded',
          failures: 0,
          verdicts: ['request_changes'],
          reviews: 3,
        } as const,
        expected: waiting(review('R1')),
      },
      {
        name: 'comment, where the reviewer could not judge, waits for a person even with rounds left',
        state: review('R1'),
        input: {
          type: 'run_ended',
          station: 'review',
          status: 'succeeded',
          failures: 0,
          verdicts: ['approve', 'comment'],
          reviews: 1,
        } as const,
        expected: waiting(review('R1')),
      },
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
      {
        name: 'a code review with changes requested goes back to build to fix them',
        state: reviewGate,
        input: { type: 'gate_decided', kind: 'code_review', decision: 'changes_requested' },
        expected: requested(reviewGate, 'build'),
      },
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
        name: 'a ticket waiting at build is refused',
        state: at('build', 'R1', 'waiting'),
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
});
