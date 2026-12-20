import { OpenGate, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifacts, Headers } from '../../src/helpers/constants';
import { deliver, pullRequestEvent } from '../utils/hooks';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import { randomUUID as uuid } from 'crypto';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import API from '../utils/api';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('A ticket whose spend reaches its cap (BUDGET_TICKET_CAP_USD)', function () {
  let headers: Record<string, string>;
  let userId: string;
  let pull: Pipeline.PullRequestRef;
  let other: Pipeline.PullRequestRef;
  let login: string;

  // NOTE: each run's station and status, without its id, cost and times
  function runsOf({ stations }: Ticket): Pick<StationRecord, 'name' | 'status'>[] {
    const runs: Pick<StationRecord, 'name' | 'status'>[] = stations.map(({ name, status }) => ({
      name,
      status,
    }));

    return runs;
  }

  beforeEach(function () {
    githubFake.reset();

    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    pull = Pipeline.newPullRequest();
    other = Pipeline.newPullRequest('Grey-Mother/agent');
    login = `octocat-${uuid()}`;
  });

  describe('2xx', function () {
    it('should wait at a budget gate at build instead of requesting build once the plan cost past the cap', async function () {
      const waiting: Ticket = await Pipeline.atBudgetGate();

      expect(Pipeline.stateOf(waiting)).toEqual({
        status: 'waiting',
        station: 'build',
        gate: { id: expect.any(String), kind: 'budget', created: expect.any(String) },
      });

      expect(runsOf(waiting)).toEqual([{ name: 'plan', status: 'succeeded' }]);
    });

    it('should request build when the budget gate is approved, and raise the cap so review is requested after it', async function () {
      const waiting: Ticket = await Pipeline.atBudgetGate();
      const gate: OpenGate = Pipeline.openGateOf(waiting);
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'approved' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: Pipeline.decidedGateOf(waiting, gate, 'approved', userId),
      });

      const building: Ticket = await Pipeline.getTicket(waiting.id);

      expect(Pipeline.stateOf(building)).toEqual({ status: 'in_progress', station: 'build' });
      expect(runsOf(building)).toEqual([
        { name: 'plan', status: 'succeeded' },
        { name: 'build', status: 'requested' },
      ]);

      const result: Record<string, unknown> = Pipeline.codeResultOf([pull]);
      const built: Ticket = await Pipeline.succeed(building, 'code', result);

      expect(Pipeline.stateOf(built)).toEqual({ status: 'in_progress', station: 'review' });
    });

    it('should cancel the ticket when the budget gate is rejected', async function () {
      const waiting: Ticket = await Pipeline.atBudgetGate();
      const gate: OpenGate = Pipeline.openGateOf(waiting);
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'rejected' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: Pipeline.decidedGateOf(waiting, gate, 'rejected', userId),
      });

      const cancelled: Ticket = await Pipeline.getTicket(waiting.id);

      expect(Pipeline.stateOf(cancelled)).toEqual({ status: 'cancelled', station: 'build' });
      expect(runsOf(cancelled)).toEqual([{ name: 'plan', status: 'succeeded' }]);
    });

    it('should finish a ticket waiting at a budget gate when its pull request is merged on GitHub, and close the gate as github:<login>', async function () {
      const waiting: Ticket = await Pipeline.builtOverCap([pull]);
      const gate: OpenGate = Pipeline.openGateOf(waiting);

      expect(Pipeline.stateOf(waiting)).toEqual({
        status: 'waiting',
        station: 'review',
        gate: { id: gate.id, kind: 'budget', created: gate.created },
      });

      const event: string = pullRequestEvent(pull, login);
      const { status, data: body }: AxiosResponse<unknown> = await deliver(event);
      const done: Ticket = await Pipeline.getTicket(waiting.id);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(Pipeline.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });

      const closed: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

      expect({ status: closed.status, body: closed.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: Pipeline.decidedGateOf(waiting, gate, 'approved', `github:${login}`),
      });
    });

    it('should merge a ticket past its cap once its code_review is approved, with no budget gate', async function () {
      const created: Ticket = await Pipeline.createTicket('R1');
      const planned: Ticket = await Pipeline.succeed(created, 'plan');
      const code: Record<string, unknown> = Pipeline.codeResultOf([pull]);
      const built: Ticket = await Pipeline.succeed(planned, 'code', code);
      const review: Record<string, unknown> = Pipeline.reviewResultOf([pull]);
      const waiting: Ticket = await Pipeline.succeedOverCap(built, 'review', review);
      const gate: OpenGate = Pipeline.openGateOf(waiting);

      expect(gate.kind).toBe('code_review');

      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'approved' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: Pipeline.decidedGateOf(waiting, gate, 'approved', userId),
      });

      const done: Ticket = await Pipeline.getTicket(waiting.id);

      expect(Pipeline.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
      expect(githubFake.mergesOf(pull)).toHaveLength(1);
    });
  });

  describe('4xx', function () {
    it('should reject changes_requested on a budget gate with 400 and keep the gate open', async function () {
      const waiting: Ticket = await Pipeline.atBudgetGate();
      const gate: OpenGate = Pipeline.openGateOf(waiting);
      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'changes_requested', comment: 'Spend less' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `Gate '${gate.id}' is a budget gate; it can only be approved or rejected`,
        },
      });

      const unchanged: Ticket = await Pipeline.getTicket(waiting.id);

      expect(Pipeline.stateOf(unchanged)).toEqual(Pipeline.stateOf(waiting));
    });

    it.each([{ status: 'approved' }, { status: 'rejected' }] as const)(
      'should refuse $status from the agent identity with 403 and keep the gate open',
      async function ({ status: decision }) {
        const waiting: Ticket = await Pipeline.atBudgetGate();
        const gate: OpenGate = Pipeline.openGateOf(waiting);
        const byAgent: Record<string, string> = {
          ...headers,
          [Headers.X_USER_ID]: Artifacts.AGENT_USER_ID,
        };

        const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
          gate.id,
          { status: decision },
          byAgent,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.FORBIDDEN,
          body: { description: `Gate '${gate.id}' is a budget gate; the agent cannot decide it` },
        });

        const unchanged: Ticket = await Pipeline.getTicket(waiting.id);

        expect(Pipeline.stateOf(unchanged)).toEqual(Pipeline.stateOf(waiting));
      },
    );

    it('should refuse to reject a budget gate with 409 once one of its pull requests is merged', async function () {
      const waiting: Ticket = await Pipeline.builtOverCap([pull, other]);
      const gate: OpenGate = Pipeline.openGateOf(waiting);
      const event: string = pullRequestEvent(pull, login);

      await deliver(event);

      const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
        gate.id,
        { status: 'rejected' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${waiting.id}' has a merged pull request; it cannot be cancelled`,
        },
      });

      const unchanged: Ticket = await Pipeline.getTicket(waiting.id);

      expect(Pipeline.stateOf(unchanged)).toEqual(Pipeline.stateOf(waiting));
    });
  });
});
