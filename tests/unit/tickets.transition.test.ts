import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { McpServersService } from '../../src/servers/mcp-servers/mcp-servers.service';
import { McpServersModel } from '../../src/servers/mcp-servers/mcp-servers.model';
import {
  PipelineTicket,
  PipelineInput,
  PipelineState,
  BudgetedState,
  JudgedVerdict,
  AgentStation,
  Transition,
  RiskLevel,
  GateKind,
} from '../../src/servers/tickets/tickets.types';
import { Pipeline, PipelineRisk } from '../../src/servers/pipeline/pipeline.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { buildGitHubApps } from '../utils/builders';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { buildPipeline, buildPipelineTicket } from '../utils/builders';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { buildModelsService } from '../utils/models';
import { Mock, vi } from 'vitest';

// NOTE: a plain object, so a test sets the cap it needs; env.ts hard-exits without a .env
const env: Record<string, number | undefined> = vi.hoisted(() => ({
  CHECKS_MAX_ROUNDS: 2,
}));

vi.mock('../../src/helpers/env', () => ({ env }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// NOTE: transition is a private method of TicketsService; the cases call it as before
const service: TicketsService = new TicketsService(
  {} as TicketsModel,
  {} as ArtifactsModel,
  {} as KafkaProducer,
  buildGitHubApps(),
  buildPipeline(),
  {} as BudgetService,
  new AiCredentialsService({} as AiCredentialsModel),
  new McpServersService({} as McpServersModel),
  buildModelsService(buildPipeline()),
);
const transition = (state: PipelineState, input: PipelineInput): Transition | undefined =>
  service['transition'](state, input);

const RISKS: (RiskLevel | undefined)[] = ['R0', 'R1', 'R2', 'R3', undefined];
const REFUSED: JudgedVerdict[][] = [['request_changes'], ['approve', 'request_changes']];
// NOTE: the review could not judge every pull request
const NOT_JUDGED: JudgedVerdict[][] = [
  ['comment'],
  ['approve', 'comment'],
  ['request_changes', 'comment'],
  ['request_changes', 'missing'],
  ['approve', 'missing'],
  ['missing'],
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

  const state: PipelineState = service['toState'](ticket, false, false, false);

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
        name: `${risk ?? 'no risk'} goes to plan`,
        state: intake(risk),
        input: { type: 'created' } as const,
        expected: requested(intake(risk), 'plan'),
      })),
      ...RISKS.map((risk) => ({
        name: `a task of an epic on ${risk ?? 'no risk'} goes to build, as its plan is the epic's`,
        state: { ...intake(risk), hasParent: true },
        input: { type: 'created' } as const,
        expected: requested({ ...intake(risk), hasParent: true }, 'build'),
      })),
      {
        name: 'a task over its cap waits at a budget gate at build',
        state: { ...intake('R1'), hasParent: true, overCap: true },
        input: { type: 'created' },
        expected: waiting(
          { ...intake('R1'), hasParent: true, overCap: true, station: 'build' },
          'budget',
        ),
      },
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

  describe('When a stopped ticket is tried again', function () {
    it.each<Row>([
      {
        name: 'a failed plan gets another plan run',
        state: at('plan', 'R1', 'failed'),
        input: { type: 'retried', refused: false },
        expected: requested(at('plan', 'R1', 'failed'), 'plan'),
      },
      ...(['plan', 'build', 'review'] as const).map((station) => ({
        name: `a ticket waiting at ${station} gets another ${station} run`,
        state: at(station, 'R2', 'waiting'),
        input: { type: 'retried', refused: false } as const,
        expected: requested(at(station, 'R2', 'waiting'), station),
      })),
      ...(['R0', 'R2'] as const).map((risk) => ({
        name: `code its review refused goes to a person at ${risk}, not to another review`,
        state: at('review', risk, 'waiting'),
        input: { type: 'retried', refused: true } as const,
        expected: waiting(at('review', risk, 'waiting'), 'code_review'),
      })),
      {
        name: 'over its cap, it waits at a budget gate instead',
        state: { ...at('build', 'R1', 'waiting'), overCap: true },
        input: { type: 'retried', refused: false },
        expected: waiting({ ...at('build', 'R1', 'waiting'), overCap: true }, 'budget'),
      },
      ...(['ready', 'in_progress', 'done', 'cancelled'] as const).map((status) => ({
        name: `a ticket that is ${status} is refused`,
        state: at('build', 'R1', status),
        input: { type: 'retried', refused: false } as const,
        expected: undefined,
      })),
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a person stops a ticket', function () {
    const overCap: PipelineState = { ...at('build', 'R2'), overCap: true };

    it.each<Row>([
      ...(['plan', 'build', 'review'] as const).map((station) => ({
        name: `a ticket running at ${station} waits there, with no gate`,
        state: at(station, 'R2'),
        input: { type: 'stopped', running: true } as const,
        expected: waiting(at(station, 'R2')),
      })),
      {
        name: 'a ticket past its cap waits with no budget gate',
        state: overCap,
        input: { type: 'stopped', running: true },
        expected: waiting(overCap),
      },
      {
        name: 'a backlog ticket is refused',
        state: at('intake', 'R2', 'ready'),
        input: { type: 'stopped', running: false },
        expected: undefined,
      },
      ...(['plan', 'build', 'review'] as const).map((station) => ({
        name: `a ticket already waiting at ${station} is refused`,
        state: at(station, 'R2', 'waiting'),
        input: { type: 'stopped', running: false } as const,
        expected: undefined,
      })),
      {
        name: 'a failed ticket is refused',
        state: at('plan', 'R2', 'failed'),
        input: { type: 'stopped', running: false },
        expected: undefined,
      },
      {
        name: 'a done ticket is refused',
        state: at('deploy', 'R2', 'done'),
        input: { type: 'stopped', running: false },
        expected: undefined,
      },
      {
        name: 'a cancelled ticket is refused',
        state: at('build', 'R2', 'cancelled'),
        input: { type: 'stopped', running: false },
        expected: undefined,
      },
      {
        name: "forge's own post at deploy is refused",
        state: at('deploy', 'R2'),
        input: { type: 'stopped', running: true },
        expected: undefined,
      },
      {
        name: 'an epic whose tasks are built is refused',
        state: at('plan', 'R2'),
        input: { type: 'stopped', running: false },
        expected: undefined,
      },
      {
        name: 'a ticket waiting for its checks is refused',
        state: at('build', 'R2'),
        input: { type: 'stopped', running: false },
        expected: undefined,
      },
      {
        name: 'a merging ticket is refused',
        state: at('review', 'R2'),
        input: { type: 'stopped', running: false },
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
      ...RISKS.map((risk) => ({
        name: `succeeded with parts on ${risk ?? 'no risk'} opens plan_approval and waits`,
        state: { ...plan(risk), proposesParts: true },
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 } as const,
        expected: waiting({ ...plan(risk), proposesParts: true }, 'plan_approval'),
      })),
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
        expected: { state: build, actions: [] },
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

    const reviewed = (
      verdicts: readonly JudgedVerdict[],
      canFixReview: boolean,
    ): PipelineInput => ({
      type: 'run_ended',
      station: 'review',
      status: 'succeeded',
      failures: 0,
      verdicts,
      canFixReview,
    });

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
      ...RISKS.flatMap((risk) =>
        REFUSED.flatMap((verdicts) => [
          {
            name: `[${verdicts.join(', ')}] on ${risk ?? 'no risk'} requests build while rounds are left`,
            state: review(risk),
            input: reviewed(verdicts, true),
            expected: requested(review(risk), 'build'),
          },
          {
            name: `[${verdicts.join(', ')}] on ${risk ?? 'no risk'} opens code_review with no rounds left`,
            state: review(risk),
            input: reviewed(verdicts, false),
            expected: waiting(review(risk), 'code_review'),
          },
        ]),
      ),
      ...RISKS.flatMap((risk) =>
        NOT_JUDGED.map((verdicts) => ({
          name: `[${verdicts.join(', ')}] on ${risk ?? 'no risk'} opens code_review, also while rounds are left`,
          state: review(risk),
          input: reviewed(verdicts, true),
          expected: waiting(review(risk), 'code_review'),
        })),
      ),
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
    ])('should refuse $name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When a person decides a gate', function () {
    const planGate: PipelineState = at('plan', 'R2', 'waiting');
    const uiGate: PipelineState = at('build', 'R1', 'waiting');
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
        name: 'an approved UI requests review',
        state: uiGate,
        input: { type: 'gate_decided', kind: 'ui_check', decision: 'approved' },
        expected: requested(uiGate, 'review'),
      },
      {
        name: 'a UI with changes requested requests build again',
        state: uiGate,
        input: { type: 'gate_decided', kind: 'ui_check', decision: 'changes_requested' },
        expected: requested(uiGate, 'build'),
      },
      {
        name: 'a rejected UI cancels the ticket and closes its pull requests',
        state: uiGate,
        input: { type: 'gate_decided', kind: 'ui_check', decision: 'rejected' },
        expected: {
          state: { ...uiGate, status: 'cancelled' },
          actions: [{ type: 'close_pull_requests' }],
        },
      },
      {
        name: 'a UI check on a ticket at review is refused',
        state: reviewGate,
        input: { type: 'gate_decided', kind: 'ui_check', decision: 'approved' },
        expected: undefined,
      },
      {
        name: 'a UI check on a ticket that is not waiting is refused',
        state: at('build', 'R1'),
        input: { type: 'gate_decided', kind: 'ui_check', decision: 'approved' },
        expected: undefined,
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

  describe('When a person approves a plan with parts', function () {
    const gate: PipelineState = { ...at('plan', 'R0', 'waiting'), proposesParts: true };
    const split: Transition = {
      state: { ...gate, status: 'in_progress' },
      actions: [{ type: 'create_parts' }],
    };

    it.each<Row>([
      {
        name: 'to split it, the ticket stays at plan and its tasks are created',
        state: gate,
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'approved', split: true },
        expected: split,
      },
      {
        name: 'to split it, a ticket at its cap is not held, as it requests no run',
        state: { ...gate, overCap: true },
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'approved', split: true },
        expected: { ...split, state: { ...split.state, overCap: true } },
      },
      {
        name: 'to build it as one, the ticket goes to build',
        state: gate,
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'approved', split: false },
        expected: requested(gate, 'build'),
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When the tasks of an epic have ended', function () {
    const slack: PipelineState = { ...at('plan', 'R1'), postsToSlack: true };

    it.each<Row>([
      {
        name: 'with one done, the epic is done',
        state: at('plan', 'R1'),
        input: { type: 'parts_ended', outcome: 'done' },
        expected: done(at('plan', 'R1')),
      },
      {
        name: 'with one done, the epic is posted to Slack first',
        state: slack,
        input: { type: 'parts_ended', outcome: 'done' },
        expected: {
          state: { ...slack, station: 'deploy' },
          actions: [{ type: 'post_to_slack' }],
        },
      },
      {
        name: 'with all cancelled, the epic is cancelled and not posted',
        state: slack,
        input: { type: 'parts_ended', outcome: 'cancelled' },
        expected: ended(slack, 'cancelled'),
      },
      ...(['ready', 'waiting', 'done', 'cancelled', 'failed'] as const).map((status) => ({
        name: `a ticket that is ${status} is refused`,
        state: at('plan', 'R1', status),
        input: { type: 'parts_ended', outcome: 'done' } as const,
        expected: undefined,
      })),
      {
        name: 'a ticket at another station is refused',
        state: at('build', 'R1'),
        input: { type: 'parts_ended', outcome: 'done' },
        expected: undefined,
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When forge has a Slack channel', function () {
    const slack = (state: PipelineState): PipelineState => ({ ...state, postsToSlack: true });
    const posting = (state: PipelineState): Transition => ({
      state: { ...state, status: 'in_progress', station: 'deploy' },
      actions: [{ type: 'post_to_slack' }],
    });
    const ran = (
      status: 'succeeded' | 'failed' | 'incomplete',
      failures: number,
    ): PipelineInput => ({
      type: 'run_ended',
      station: 'deploy',
      status,
      failures,
    });

    it.each<Row>([
      {
        name: 'a merged ticket is posted first, even past its cap',
        state: { ...slack(at('review', 'R1', 'waiting')), overCap: true },
        input: { type: 'merged' },
        expected: posting({ ...slack(at('review', 'R1', 'waiting')), overCap: true }),
      },
      {
        name: 'a posted ticket is done',
        state: slack(at('deploy', 'R1')),
        input: ran('succeeded', 0),
        expected: done(slack(at('deploy', 'R1'))),
      },
      {
        name: 'a post that failed is not tried again, and does not hold the ticket',
        state: slack(at('deploy', 'R1')),
        input: ran('failed', 1),
        expected: done(slack(at('deploy', 'R1'))),
      },
      {
        name: 'a post cut short is tried again',
        state: slack(at('deploy', 'R1')),
        input: ran('incomplete', 1),
        expected: posting(slack(at('deploy', 'R1'))),
      },
      {
        name: 'a second post cut short does not hold the ticket',
        state: slack(at('deploy', 'R1')),
        input: ran('incomplete', 2),
        expected: done(slack(at('deploy', 'R1'))),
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

  describe('When the checks of its pull requests end', function () {
    const atCodeReview = (state: PipelineState): Transition =>
      waiting({ ...state, station: 'review' }, 'code_review');

    it.each<Row>([
      ...RISKS.flatMap((risk): Row[] => {
        const build: PipelineState = at('build', risk);
        const noRounds: PipelineState = { ...build, canFixChecks: false };
        const unseen: PipelineState = { ...build, needsUiCheck: true };
        const unseenNoRounds: PipelineState = { ...unseen, canFixChecks: false };
        const name: string = risk ?? 'no risk';

        return [
          {
            name: `passed on ${name} requests review`,
            state: build,
            input: { type: 'checks_ended', result: 'passed' },
            expected: requested(build, 'review'),
          },
          {
            name: `failed on ${name} requests build while rounds are left`,
            state: build,
            input: { type: 'checks_ended', result: 'failed' },
            expected: requested(build, 'build'),
          },
          {
            name: `failed on ${name} opens code_review once none are left`,
            state: noRounds,
            input: { type: 'checks_ended', result: 'failed' },
            expected: atCodeReview(noRounds),
          },
          {
            name: `timed out on ${name} opens code_review`,
            state: build,
            input: { type: 'checks_ended', result: 'timed_out' },
            expected: atCodeReview(build),
          },
          {
            name: `passed on ${name} opens ui_check while a person must see the screenshots`,
            state: unseen,
            input: { type: 'checks_ended', result: 'passed' },
            expected: waiting(unseen, 'ui_check'),
          },
          {
            name: `failed on ${name} requests build, whatever a person must see`,
            state: unseen,
            input: { type: 'checks_ended', result: 'failed' },
            expected: requested(unseen, 'build'),
          },
          {
            name: `failed on ${name} opens code_review once none are left, whatever a person must see`,
            state: unseenNoRounds,
            input: { type: 'checks_ended', result: 'failed' },
            expected: atCodeReview(unseenNoRounds),
          },
          ...(['timed_out', 'closed'] as const).map((result): Row => ({
            name: `${result} on ${name} opens code_review, whatever a person must see`,
            state: unseen,
            input: { type: 'checks_ended', result },
            expected: atCodeReview(unseen),
          })),
        ];
      }),
      {
        name: 'at review is refused',
        state: at('review', 'R1'),
        input: { type: 'checks_ended', result: 'passed' },
        expected: undefined,
      },
      {
        name: 'on a waiting ticket is refused',
        state: at('build', 'R1', 'waiting'),
        input: { type: 'checks_ended', result: 'passed' },
        expected: undefined,
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });

    it('should open code_review for an approved R0 review of a pull request without checks', function () {
      const review: PipelineState = at('review', 'R0');

      expect(
        transition(review, {
          type: 'run_ended',
          station: 'review',
          status: 'succeeded',
          failures: 0,
          verdicts: ['approve'],
          unchecked: true,
        }),
      ).toEqual(waiting(review, 'code_review'));
    });

    it.each([
      { name: 'rounds are used up', overrides: { checks_rounds: 2 } },
      {
        name: "the ticket's own copy has no failed_checks wording",
        overrides: {
          copy: buildPipeline({
            tasks: { ...buildPipeline().tasks, build: { task: 'Build {key}' } },
          }),
        },
      },
    ])('should not fix checks when $name', function ({ overrides }) {
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'build', ...overrides });

      expect(service['toState'](ticket, false, false, false).canFixChecks).toBe(false);
    });
  });

  describe('When reading the state of a ticket', function () {
    it.each([
      { risk: 'R0', pipeline: { planApproval: false, uiCheck: false, codeReview: false } },
      { risk: 'R1', pipeline: { planApproval: false, uiCheck: true, codeReview: true } },
      { risk: 'R2', pipeline: { planApproval: true, uiCheck: true, codeReview: true } },
      { risk: 'R3', pipeline: { planApproval: true, uiCheck: true, codeReview: true } },
    ] as const)(
      "should carry what the ticket's copy turns on for $risk",
      function ({ risk, pipeline }) {
        const expected: PipelineState = {
          status: 'in_progress',
          station: 'plan',
          risk,
          pipeline,
          maxAttempts: 2,
          overCap: false,
          postsToSlack: false,
          canFixChecks: true,
          needsUiCheck: false,
          hasParent: false,
          proposesParts: false,
        };

        expect(at('plan', risk)).toEqual(expected);
      },
    );

    it("should count no risk as R3 of the ticket's copy", function () {
      const expected: PipelineState = {
        status: 'in_progress',
        station: 'plan',
        pipeline: { planApproval: true, uiCheck: true, codeReview: true },
        maxAttempts: 2,
        overCap: false,
        postsToSlack: false,
        canFixChecks: true,
        needsUiCheck: false,
        hasParent: false,
        proposesParts: false,
      };

      expect(at('plan')).toEqual(expected);
    });

    it("should carry the ticket's own copy, not the loaded pipeline", function () {
      const copy: Pipeline = buildPipeline({
        defaults: { max_attempts: 4, max_rounds: 2 },
        risks: {
          R0: { gates: [] },
          R1: { gates: ['plan_approval'] },
          R2: { gates: [] },
          R3: { gates: [] },
        },
      });

      const expected: PipelineState = {
        status: 'in_progress',
        station: 'build',
        risk: 'R1',
        pipeline: { planApproval: true, uiCheck: false, codeReview: false },
        maxAttempts: 4,
        overCap: false,
        postsToSlack: false,
        canFixChecks: true,
        needsUiCheck: false,
        hasParent: false,
        proposesParts: false,
      };

      expect(at('build', 'R1', 'in_progress', copy)).toEqual(expected);
    });
  });

  describe("When the ticket's spend has reached its cap", function () {
    // NOTE: the same state once the ticket's spend has reached its cap
    const over = (state: PipelineState): PipelineState => ({ ...state, overCap: true });

    // NOTE: the same state once the creator's plan pays for the next run of this station
    const onPlan = (state: PipelineState, station: AgentStation): PipelineState => ({
      ...state,
      payers: {
        plan: { paid_by: 'gateway' },
        build: { paid_by: 'gateway' },
        review: { paid_by: 'gateway' },
        [station]: { paid_by: 'plan' },
      },
    });

    const raised = (state: PipelineState, station: AgentStation): Transition => ({
      state: { ...state, status: 'in_progress', station },
      actions: [{ type: 'request_run', station }, { type: 'raise_cap' }],
    });

    const cancelled = (state: PipelineState): Transition => ({
      state: { ...state, status: 'cancelled' },
      actions: [{ type: 'close_pull_requests' }],
    });

    const heldAt = (state: PipelineState, station: AgentStation): Transition =>
      waiting({ ...state, station }, 'budget');

    const refused: PipelineInput = {
      type: 'run_ended',
      station: 'review',
      status: 'succeeded',
      failures: 0,
      verdicts: ['request_changes'],
      canFixReview: true,
    };

    it.each<Row>([
      {
        name: 'a new ticket waits at a budget gate at plan instead of requesting plan',
        state: over(at('intake', 'R1', 'ready')),
        input: { type: 'created' },
        expected: heldAt(over(at('intake', 'R1', 'ready')), 'plan'),
      },
      {
        name: 'a succeeded plan on R1 waits at a budget gate at build instead of requesting build',
        state: over(at('plan', 'R1')),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: heldAt(over(at('plan', 'R1')), 'build'),
      },
      {
        name: 'a succeeded plan on R2 opens plan_approval, which requests no run',
        state: over(at('plan', 'R2')),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: waiting(over(at('plan', 'R2')), 'plan_approval'),
      },
      {
        name: "a run on the creator's plan starts, as it spends no budget",
        state: onPlan(over(at('plan', 'R1')), 'build'),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: requested(onPlan(over(at('plan', 'R1')), 'build'), 'build'),
      },
      {
        name: 'a LiteLLM run waits, whatever pays for the other stations',
        state: onPlan(over(at('plan', 'R1')), 'review'),
        input: { type: 'run_ended', station: 'plan', status: 'succeeded', failures: 0 },
        expected: heldAt(onPlan(over(at('plan', 'R1')), 'review'), 'build'),
      },
      {
        name: 'an approved plan waits at a budget gate at build',
        state: over(at('plan', 'R2', 'waiting')),
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'approved' },
        expected: heldAt(over(at('plan', 'R2', 'waiting')), 'build'),
      },
      {
        name: 'a plan with changes requested waits at a budget gate at plan',
        state: over(at('plan', 'R2', 'waiting')),
        input: { type: 'gate_decided', kind: 'plan_approval', decision: 'changes_requested' },
        expected: heldAt(over(at('plan', 'R2', 'waiting')), 'plan'),
      },
      {
        name: 'a succeeded build waits at a budget gate at review',
        state: over(at('build', 'R1')),
        input: { type: 'checks_ended', result: 'passed' },
        expected: heldAt(over(at('build', 'R1')), 'review'),
      },
      {
        name: 'failed checks on R1 wait at a budget gate at build',
        state: over(at('build', 'R1')),
        input: { type: 'checks_ended', result: 'failed' },
        expected: heldAt(over(at('build', 'R1')), 'build'),
      },
      {
        name: 'a retry waits at a budget gate at its station',
        state: over(at('build', 'R1')),
        input: { type: 'run_ended', station: 'build', status: 'failed', failures: 1 },
        expected: heldAt(over(at('build', 'R1')), 'build'),
      },
      {
        name: 'passed checks with screenshots to see open ui_check, which requests no run',
        state: over({ ...at('build', 'R1'), needsUiCheck: true }),
        input: { type: 'checks_ended', result: 'passed' },
        expected: waiting(over({ ...at('build', 'R1'), needsUiCheck: true }), 'ui_check'),
      },
      {
        name: 'an approved UI waits at a budget gate at review',
        state: over(at('build', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'ui_check', decision: 'approved' },
        expected: heldAt(over(at('build', 'R1', 'waiting')), 'review'),
      },
      {
        name: 'a UI with changes requested waits at a budget gate at build',
        state: over(at('build', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'ui_check', decision: 'changes_requested' },
        expected: heldAt(over(at('build', 'R1', 'waiting')), 'build'),
      },
      {
        name: 'a code review with changes requested waits at a budget gate at build',
        state: over(at('review', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'code_review', decision: 'changes_requested' },
        expected: heldAt(over(at('review', 'R1', 'waiting')), 'build'),
      },
      {
        name: 'an approved budget gate requests the run and raises the cap',
        state: over(at('build', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'budget', decision: 'approved' },
        expected: raised(over(at('build', 'R1', 'waiting')), 'build'),
      },
      {
        name: 'an approved budget gate at review requests review and raises the cap',
        state: over(at('review', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'budget', decision: 'approved' },
        expected: raised(over(at('review', 'R1', 'waiting')), 'review'),
      },
      {
        name: 'an approved budget gate under the cap requests the run and raises the cap',
        state: at('plan', 'R1', 'waiting'),
        input: { type: 'gate_decided', kind: 'budget', decision: 'approved' },
        expected: raised(at('plan', 'R1', 'waiting'), 'plan'),
      },
      {
        name: 'a rejected budget gate cancels the ticket and closes its pull requests',
        state: over(at('build', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'budget', decision: 'rejected' },
        expected: cancelled(over(at('build', 'R1', 'waiting'))),
      },
      {
        name: 'a budget gate with changes requested is refused',
        state: over(at('build', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'budget', decision: 'changes_requested' },
        expected: undefined,
      },
      {
        name: 'a budget decision on a ticket that is not waiting is refused',
        state: over(at('build', 'R1')),
        input: { type: 'gate_decided', kind: 'budget', decision: 'approved' },
        expected: undefined,
      },
      {
        name: 'a refused review waits at a budget gate at build',
        state: over(at('review', 'R0')),
        input: refused,
        expected: heldAt(over(at('review', 'R0')), 'build'),
      },
      {
        name: "a refused review requests build when the creator's plan pays",
        state: onPlan(over(at('review', 'R0')), 'build'),
        input: refused,
        expected: requested(onPlan(over(at('review', 'R0')), 'build'), 'build'),
      },
      {
        name: 'every PR approved on R0 still merges',
        state: over(at('review', 'R0')),
        input: {
          type: 'run_ended',
          station: 'review',
          status: 'succeeded',
          failures: 0,
          verdicts: ['approve'],
        },
        expected: merging(over(at('review', 'R0'))),
      },
      {
        name: 'an approved code review still merges',
        state: over(at('review', 'R1', 'waiting')),
        input: { type: 'gate_decided', kind: 'code_review', decision: 'approved' },
        expected: merging(over(at('review', 'R1', 'waiting'))),
      },
      {
        name: 'a ticket waiting at review is still done when merged',
        state: over(at('review', 'R1', 'waiting')),
        input: { type: 'merged' },
        expected: done(over(at('review', 'R1', 'waiting'))),
      },
      {
        name: 'a ticket waiting at build is still done when merged',
        state: over(at('build', 'R1', 'waiting')),
        input: { type: 'merged' },
        expected: done(over(at('build', 'R1', 'waiting'))),
      },
      {
        name: 'a failed merge still opens code_review',
        state: over(at('review', 'R1')),
        input: { type: 'merge_failed' },
        expected: waiting(over(at('review', 'R1')), 'code_review'),
      },
      {
        name: 'a person still cancels it',
        state: over(at('build', 'R1', 'waiting')),
        input: { type: 'cancelled' },
        expected: cancelled(over(at('build', 'R1', 'waiting'))),
      },
    ])('$name', function ({ state, input, expected }) {
      expect(transition(state, input)).toEqual(expected);
    });
  });

  describe('When reading whether the spend has reached its cap', function () {
    interface CapRow {
      name: string;
      step: number;
      cost: number;
      cap?: number;
      capUsd: number;
      expected: boolean;
    }

    const getCost: Mock = vi.fn();
    const listProposedRows: Mock = vi.fn();
    const model: TicketsModel = { getCost, listProposedRows } as unknown as TicketsModel;
    const readState = (ticket: PipelineTicket): Promise<BudgetedState> =>
      service['readState'](model, ticket);

    beforeEach(function () {
      vi.resetAllMocks();
      listProposedRows.mockResolvedValue([]);
    });

    afterAll(function () {
      env.BUDGET_TICKET_CAP_USD = undefined;
    });

    it('should never be over without BUDGET_TICKET_CAP_USD, and not read the cost', async function () {
      env.BUDGET_TICKET_CAP_USD = undefined;

      const ticket: PipelineTicket = buildPipelineTicket({ cost_cap_usd: 1 });
      const { state, budget }: BudgetedState = await readState(ticket);

      expect({ overCap: state.overCap, budget }).toEqual({ overCap: false, budget: undefined });
      expect(getCost).not.toHaveBeenCalled();
    });

    it.each<CapRow>([
      {
        name: 'a cost past BUDGET_TICKET_CAP_USD is over',
        step: 1,
        cost: 1.5,
        capUsd: 1,
        expected: true,
      },
      {
        name: 'a cost at BUDGET_TICKET_CAP_USD is over',
        step: 1,
        cost: 1,
        capUsd: 1,
        expected: true,
      },
      {
        name: 'a cost under BUDGET_TICKET_CAP_USD is not',
        step: 1,
        cost: 0.5,
        capUsd: 1,
        expected: false,
      },
      {
        name: 'a cost under a raised cap is not',
        step: 1,
        cost: 1.5,
        cap: 2.5,
        capUsd: 2.5,
        expected: false,
      },
      {
        name: 'a cost at a raised cap is over',
        step: 1,
        cost: 2.5,
        cap: 2.5,
        capUsd: 2.5,
        expected: true,
      },
      {
        name: 'a cost past an older raised cap but under a higher BUDGET_TICKET_CAP_USD is not',
        step: 3,
        cost: 2.75,
        cap: 2.5,
        capUsd: 3,
        expected: false,
      },
      {
        name: 'a cost at a higher BUDGET_TICKET_CAP_USD than the raised cap is over',
        step: 3,
        cost: 3,
        cap: 2.5,
        capUsd: 3,
        expected: true,
      },
      {
        name: 'a cost under a raised cap, past a lowered BUDGET_TICKET_CAP_USD, is not',
        step: 0.5,
        cost: 1,
        cap: 2.5,
        capUsd: 2.5,
        expected: false,
      },
    ])('$name', async function ({ step, cost, cap, capUsd, expected }) {
      const ticket: PipelineTicket = buildPipelineTicket({ ...(cap && { cost_cap_usd: cap }) });

      env.BUDGET_TICKET_CAP_USD = step;
      getCost.mockResolvedValue(cost);

      const { state, budget }: BudgetedState = await readState(ticket);

      expect({ overCap: state.overCap, budget }).toEqual({
        overCap: expected,
        budget: { cost_usd: cost, cap_usd: capUsd },
      });
      expect(getCost).toHaveBeenCalledExactlyOnceWith(ticket.id);
    });
  });

  describe("When the ticket's copy differs from the loaded pipeline", function () {
    // NOTE: a copy stamped while R0 had skip: [plan]; cast, since the schema no longer has the key
    const skipsPlan: PipelineRisk = { skip: ['plan'], gates: [] } as PipelineRisk;
    const copy: Pipeline = buildPipeline({
      defaults: { max_attempts: 1, max_rounds: 2 },
      risks: {
        R0: skipsPlan,
        R1: { gates: ['plan_approval', 'code_review'] },
        R2: { gates: [] },
        R3: { gates: ['plan_approval', 'code_review'] },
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
        name: 'a new R0 ticket whose copy still says skip: [plan] goes to plan',
        state: own('intake', 'R0', 'ready'),
        input: { type: 'created' },
        expected: requested(own('intake', 'R0', 'ready'), 'plan'),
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
