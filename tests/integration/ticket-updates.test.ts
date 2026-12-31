import githubFake, { FakePullRequest, FakeRequest, FakeBody } from '../utils/github';
import * as Types from '../../src/servers/tickets/tickets.types';
import { Common, Headers } from '../../src/helpers/constants';
import { BOT_LOGIN, checkRun } from '../utils/github';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import { randomUUID as uuid } from 'crypto';
import listener from '../utils/kafka';
import { AxiosResponse } from 'axios';
import API from '../utils/api';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('PATCH /v1/tickets/:id', function () {
  interface FieldEdit {
    name: string;
    change: Types.TicketEdit;
  }

  interface BacklogStart {
    name: string;
    level: Types.RiskLevel;
    station: Types.AgentStation;
    agent_type: Types.AgentType;
  }

  interface CancelCase {
    name: string;
    setup: () => Promise<Types.Ticket>;
    closes: FakeBody[];
  }

  interface StopCase {
    name: string;
    station: Types.AgentStation;
    setup: () => Promise<Types.Ticket>;
  }

  interface UnstoppableCase {
    name: string;
    setup: () => Promise<Types.Ticket>;
    state: string;
  }

  interface LateCase {
    name: string;
    repository: string;
    remote: Partial<FakePullRequest>;
    // NOTE: another live ticket holds the pull request
    held: boolean;
    readable: boolean;
    closes: FakeBody[];
  }

  interface Rejected {
    name: string;
    change: Record<string, unknown>;
    description: string;
  }

  interface Refused {
    name: string;
    change: Types.UpdateTicketInput;
    description: (id: string) => string;
  }

  type Answer = { status: number; body: unknown };

  let headers: Record<string, string>;
  let userId: string;
  let pull: Pipeline.PullRequestRef;

  // NOTE: the bodies forge sent to update the test's pull request, e.g. to close it
  const updatesOfPull = (): (FakeBody | undefined)[] => {
    const requests: FakeRequest[] = githubFake.requestsTo(
      'PATCH',
      pull.repository.toLowerCase(),
      pull.number,
    );
    const updates: (FakeBody | undefined)[] = requests.map(({ body: sent }) => sent);

    return updates;
  };

  // NOTE: both answers, the lower status first
  const answersOf = (responses: AxiosResponse<unknown>[]): Answer[] => {
    const answers: Answer[] = responses
      .map(({ status, data: body }) => ({ status, body }))
      .toSorted((a, b) => a.status - b.status);

    return answers;
  };

  beforeAll(async function () {
    await listener.start();
  });

  afterAll(async function () {
    await listener.stop();
  });

  beforeEach(function () {
    githubFake.reset();

    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    pull = Pipeline.newPullRequest();
  });

  describe('2xx', function () {
    const edits: FieldEdit[] = [
      { name: 'title', change: { title: 'Remove the old checkout flag' } },
      { name: 'description', change: { description: 'Rolled out in April.' } },
      { name: 'dod', change: { dod: ['The flag is gone', 'The config is clean'] } },
      { name: 'repositories', change: { repositories: ['Grey-Mother/forge-ui'] } },
      { name: 'tags', change: { tags: ['cleanup', 'checkout'] } },
      { name: 'priority', change: { priority: 'high' } },
      { name: 'type', change: { type: 'bug' } },
      { name: 'rank', change: { rank: 12.5 } },
      { name: 'a higher risk, with no reason', change: { risk: { level: 'R2' } } },
      {
        name: 'a lower risk, with a reason',
        change: { risk: { level: 'R0', reason: 'Copy change only' } },
      },
    ];

    it.each(edits)('should change $name and answer the ticket', async function ({ change }) {
      const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R1');

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        change,
        headers,
      );

      const expected: Types.Ticket = { ...ticket, ...change, modified: expect.any(String) };
      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
      expect(stored).toEqual(body);
    });

    it('should drop the stored reason when a risk is sent without one', async function () {
      const input: Types.CreateTicketInput = {
        ...Pipeline.ticketInput,
        risk: { level: 'R1', reason: 'Touches checkout' },
        status: 'ready',
      };

      const { data: ticket }: AxiosResponse<Types.Ticket> = await API.createTicket(input, headers);

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { risk: { level: 'R2' } },
        headers,
      );

      const expected: Types.Ticket = {
        ...ticket,
        risk: { level: 'R2' },
        modified: expect.any(String),
      };
      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
      expect(stored).toEqual(body);
    });

    it('should give a running plan the edit in its next prompt, without restarting it', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');
      const [run]: Types.RunSummary[] = ticket.runs;
      const title: string = 'Remove the old checkout flag';

      await API.reportRun(ticket.id, run.id, { status: 'running' });

      const running: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { title },
        headers,
      );

      const { data: instructions }: AxiosResponse<Types.RunInstructions> =
        await API.getRunInstructions(ticket.id, run.id);

      const edited: Types.Ticket = { ...running, title };

      expect({ status, body, instructions }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...running, title, modified: expect.any(String) },
        instructions: await Pipeline.getInstructions('plan', edited),
      });
    });

    const starts: BacklogStart[] = [
      { name: 'requests plan', level: 'R1', station: 'plan', agent_type: 'plan' },
      { name: 'requests plan on R0', level: 'R0', station: 'plan', agent_type: 'plan' },
    ];

    it.each(starts)(
      'should start a backlog ticket with the edits sent: it $name and publishes the run',
      async function ({ level, station, agent_type }) {
        const ticket: Types.Ticket = await Pipeline.createBacklogTicket(level);
        const repositories: string[] = ['Grey-Mother/forge-ui'];

        const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
          ticket.id,
          { status: 'in_progress', repositories },
          headers,
        );

        const events: Types.StationRequested[] = await listener.waitFor(ticket.id, 1);
        const started: Types.Ticket = Pipeline.startedOf({ ...ticket, repositories }, station);

        expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: started });
        expect(events).toEqual([
          {
            run_id: body.runs[0].id,
            ticket_id: ticket.id,
            ticket_key: ticket.key,
            station,
            agent_type,
            attempt: 1,
            repositories,
            organization: ticket.organization,
          },
        ]);
      },
    );

    it('should start a backlog ticket at the rank sent with it, not at the top of its new column', async function () {
      const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R1');
      const rank: number = 12.5;

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'in_progress', rank },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const started: Types.Ticket = { ...Pipeline.startedOf(ticket, 'plan'), rank };

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: started });
      expect(stored).toEqual(body);
    });

    it('should try a stopped ticket again with a new run of its station, and publish it', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');
      const retried: Types.Ticket = await Pipeline.fail(ticket, 'plan');
      const failed: Types.Ticket = await Pipeline.fail(retried, 'plan');

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'in_progress' },
        headers,
      );

      const events: Types.StationRequested[] = await listener.settled(ticket.id);
      const attempts: number[] = events.map(({ attempt }) => attempt);

      expect(failed.status).toBe('failed');
      expect(status).toBe(HttpStatusCodes.OK);
      expect(body).toMatchObject({ status: 'in_progress', station: 'plan' });
      expect(body.runs).toHaveLength(3);
      expect(body.runs[2]).toMatchObject({ station: 'plan', status: 'requested', attempt: 3 });
      expect(attempts).toEqual([1, 2, 3]);
    });

    it('should start a backlog ticket once when two starts are sent at the same time', async function () {
      const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R1');

      const responses: AxiosResponse<unknown>[] = await Promise.all([
        API.updateTicket(ticket.id, { status: 'in_progress' }, headers),
        API.updateTicket(ticket.id, { status: 'in_progress' }, headers),
      ]);

      const answers: Answer[] = answersOf(responses);
      const started: Types.Ticket = Pipeline.startedOf(ticket, 'plan');
      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const events: Types.StationRequested[] = await listener.settled(ticket.id);

      expect(answers).toEqual([
        { status: HttpStatusCodes.OK, body: started },
        {
          status: HttpStatusCodes.CONFLICT,
          body: {
            description: `Ticket '${ticket.id}' is in_progress at plan; only a backlog or a stopped ticket can be started`,
          },
        },
      ]);
      expect(stored).toEqual(started);
      expect(events).toEqual([
        {
          run_id: stored.runs[0].id,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          station: 'plan',
          agent_type: 'plan',
          attempt: 1,
          repositories: ticket.repositories,
          organization: ticket.organization,
        },
      ]);
    });

    const stops: StopCase[] = [
      {
        name: 'a ticket whose plan run is requested',
        station: 'plan',
        setup: (): Promise<Types.Ticket> => Pipeline.createTicket('R1'),
      },
      {
        name: 'a ticket whose build run is running',
        station: 'build',
        setup: Pipeline.whileBuilding,
      },
      {
        name: 'a ticket whose review run is requested',
        station: 'review',
        setup: (): Promise<Types.Ticket> => Pipeline.inReview([pull]),
      },
    ];

    it.each(stops)(
      'should stop $name: end its run and hold it there, with no gate, no event and its pull requests open',
      async function ({ setup }) {
        const before: Types.Ticket = await setup();
        const published: Types.StationRequested[] = await listener.settled(before.id);

        const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
          before.id,
          { status: 'waiting' },
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(before.id);
        const events: Types.StationRequested[] = await listener.settled(before.id);
        const stopped: Types.Ticket = Pipeline.stoppedOf(before);
        const updates: (FakeBody | undefined)[] = updatesOfPull();

        expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: stopped });
        expect(stored).toEqual(body);
        expect(events).toEqual(published);
        expect(updates).toEqual([]);
      },
    );

    it('should save the fields sent with a stop', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');
      const title: string = 'Remove the old checkout flag';

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'waiting', title },
        headers,
      );

      const stopped: Types.Ticket = { ...Pipeline.stoppedOf(ticket), title };

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: stopped });
    });

    it('should stop a ticket once when two stops are sent at the same time', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');

      const responses: AxiosResponse<unknown>[] = await Promise.all([
        API.updateTicket(ticket.id, { status: 'waiting' }, headers),
        API.updateTicket(ticket.id, { status: 'waiting' }, headers),
      ]);

      const answers: Answer[] = answersOf(responses);
      const stopped: Types.Ticket = Pipeline.stoppedOf(ticket);
      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect(answers).toEqual([
        { status: HttpStatusCodes.OK, body: stopped },
        {
          status: HttpStatusCodes.CONFLICT,
          body: {
            description: `Ticket '${ticket.id}' is waiting at plan; it has no agent run to stop`,
          },
        },
      ]);
      expect(stored).toEqual(stopped);
    });

    it('should list a stopped run with its reason, and answer it alone with that as its error', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');
      const [run]: Types.RunSummary[] = ticket.runs;

      await API.updateTicket(ticket.id, { status: 'waiting' }, headers);

      const { runs }: Types.Ticket = Pipeline.stoppedOf(ticket);
      const listed: AxiosResponse<unknown> = await API.listRuns(ticket.id);
      const read: AxiosResponse<unknown> = await API.getRun(ticket.id, run.id);

      expect({ status: listed.status, body: listed.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: { data: runs },
      });
      expect({ status: read.status, body: read.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id: run.id,
          ticket_id: ticket.id,
          station: 'plan',
          attempt: 1,
          status: 'failed',
          error: 'stopped',
          finished: expect.any(String),
          created: expect.any(String),
          modified: expect.any(String),
        },
      });
    });

    it.each(stops)(
      'should try $name again once stopped, with one new run at $station and no gate',
      async function ({ station, setup }) {
        const before: Types.Ticket = await setup();
        const published: Types.StationRequested[] = await listener.settled(before.id);

        const { data: stopped }: AxiosResponse<Types.Ticket> = await API.updateTicket(
          before.id,
          { status: 'waiting' },
          headers,
        );

        const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
          before.id,
          { status: 'in_progress' },
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(before.id);
        const events: Types.StationRequested[] = await listener.settled(before.id);
        const requested: Types.RunSummary = {
          id: expect.any(String),
          station,
          status: 'requested',
          attempt: 2,
          created: expect.any(String),
        };

        const again: Types.Ticket = {
          ...stopped,
          status: 'in_progress',
          runs: [...stopped.runs, requested],
          modified: expect.any(String),
        };

        const run_id: string | undefined = stored.runs.at(-1)?.id;

        expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: again });
        expect(stored).toEqual(body);
        expect(events).toEqual([
          ...published,
          expect.objectContaining({ run_id, station, attempt: 2 }),
        ]);
      },
    );

    it('should count a stopped run as a failed attempt, so the next failure is not retried', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');

      await API.updateTicket(ticket.id, { status: 'waiting' }, headers);

      const { data: again }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'in_progress' },
        headers,
      );

      const failed: Types.Ticket = await Pipeline.fail(again, 'plan');
      const events: Types.StationRequested[] = await listener.settled(ticket.id);
      const attempts: number[] = events.map(({ attempt }) => attempt);
      const state: Record<string, unknown> = Pipeline.stateOf(failed);

      expect(state).toEqual({ status: 'failed', station: 'plan' });
      expect(failed.runs).toEqual([
        expect.objectContaining({ status: 'failed', reason: 'stopped', attempt: 1 }),
        expect.objectContaining({ status: 'failed', reason: 'The agent stopped', attempt: 2 }),
      ]);
      expect(attempts).toEqual([1, 2]);
    });

    it('should cancel a stopped ticket, and close its open pull requests', async function () {
      const ticket: Types.Ticket = await Pipeline.inReview([pull]);

      const { data: stopped }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'waiting' },
        headers,
      );

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'cancelled' },
        headers,
      );

      const cancelled: Types.Ticket = Pipeline.cancelledOf(stopped);
      const updates: (FakeBody | undefined)[] = updatesOfPull();

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: cancelled });
      expect(updates).toEqual([{ state: 'closed' }]);
    });

    it('should store the usage of a late report on a stopped run once, and move nothing', async function () {
      const ticket: Types.Ticket = await Pipeline.whileBuilding();
      const [, run]: Types.RunSummary[] = ticket.runs;
      const result: Record<string, unknown> = Pipeline.codeResultOf([pull]);
      const report: Record<string, unknown> = {
        status: 'succeeded',
        result,
        usage: { cost: 1.25 },
      };
      const published: Types.StationRequested[] = await listener.settled(ticket.id);

      const { data: stopped }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'waiting' },
        headers,
      );

      const first: AxiosResponse<unknown> = await API.reportRun(ticket.id, run.id, report);
      const once: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const second: AxiosResponse<unknown> = await API.reportRun(ticket.id, run.id, report);
      const twice: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const events: Types.StationRequested[] = await listener.settled(ticket.id);
      const updates: (FakeBody | undefined)[] = updatesOfPull();
      const [plan, build]: Types.RunSummary[] = stopped.runs;
      const late: Record<string, unknown> = {
        id: run.id,
        ticket_id: ticket.id,
        station: 'build',
        attempt: 1,
        status: 'failed',
        error: 'stopped',
        cost_usd: 1.25,
        usage: { cost: 1.25 },
        started: expect.any(String),
        finished: expect.any(String),
        created: expect.any(String),
        modified: expect.any(String),
      };

      const charged: Types.Ticket = {
        ...stopped,
        cost_usd: 1.25,
        runs: [plan, { ...build, cost_usd: 1.25 }],
        modified: expect.any(String),
      };

      expect([
        { status: first.status, body: first.data },
        { status: second.status, body: second.data },
      ]).toEqual([
        { status: HttpStatusCodes.OK, body: late },
        { status: HttpStatusCodes.OK, body: late },
      ]);
      expect(once).toEqual(charged);
      expect(twice).toEqual(once);
      expect(events).toEqual(published);
      expect(updates).toEqual([]);
    });

    const cancels: CancelCase[] = [
      {
        name: 'a backlog ticket',
        setup: (): Promise<Types.Ticket> => Pipeline.createBacklogTicket('R1'),
        closes: [],
      },
      {
        name: 'a ticket whose plan run is requested',
        setup: (): Promise<Types.Ticket> => Pipeline.createTicket('R1'),
        closes: [],
      },
      {
        name: 'a ticket waiting at plan_approval',
        setup: Pipeline.atPlanApproval,
        closes: [],
      },
      {
        name: 'a ticket whose build run is running',
        setup: Pipeline.whileBuilding,
        closes: [],
      },
      {
        name: 'a ticket whose plan failed on every attempt (needs a person)',
        setup: async (): Promise<Types.Ticket> => {
          const ticket: Types.Ticket = await Pipeline.createTicket('R1');
          const retried: Types.Ticket = await Pipeline.fail(ticket, 'plan');
          const failed: Types.Ticket = await Pipeline.fail(retried, 'plan');

          return failed;
        },
        closes: [],
      },
      {
        name: 'a ticket whose review run is requested',
        setup: (): Promise<Types.Ticket> => Pipeline.inReview([pull]),
        closes: [{ state: 'closed' }],
      },
      {
        name: 'a ticket waiting at code_review',
        setup: (): Promise<Types.Ticket> => Pipeline.atCodeReview([pull]),
        closes: [{ state: 'closed' }],
      },
      {
        name: "a ticket at code_review, leaving a person's pull request open",
        setup: (): Promise<Types.Ticket> => {
          githubFake.setPull(pull.repository, pull.number, { author: 'octocat' });

          return Pipeline.atCodeReview([pull]);
        },
        closes: [],
      },
    ];

    it.each(cancels)(
      'should cancel $name: end its run, reject its gate, close its pull requests and publish nothing',
      async function ({ setup, closes }) {
        const ticket: Types.Ticket = await setup();
        const before: Types.Ticket = await Pipeline.getTicket(ticket.id);
        const published: Types.StationRequested[] = await listener.settled(ticket.id);

        const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
          ticket.id,
          { status: 'cancelled' },
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
        const events: Types.StationRequested[] = await listener.settled(ticket.id);
        const cancelled: Types.Ticket = Pipeline.cancelledOf(before);
        const updates: (FakeBody | undefined)[] = updatesOfPull();

        expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: cancelled });
        expect(stored).toEqual(body);
        expect(updates).toEqual(closes);
        expect(events).toEqual(published);

        if (!before.gate) return;

        const gate: AxiosResponse<Types.Gate> = await API.getGateById(before.gate.id, headers);
        const rejected: Types.Gate = Pipeline.decidedGateOf(
          before,
          before.gate,
          'rejected',
          userId,
        );

        expect({ status: gate.status, body: gate.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: rejected,
        });
      },
    );

    it('should cancel a ticket once when two cancels are sent at the same time', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');

      const responses: AxiosResponse<unknown>[] = await Promise.all([
        API.updateTicket(ticket.id, { status: 'cancelled' }, headers),
        API.updateTicket(ticket.id, { status: 'cancelled' }, headers),
      ]);

      const answers: Answer[] = answersOf(responses);
      const cancelled: Types.Ticket = Pipeline.cancelledOf(ticket);
      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect(answers).toEqual([
        { status: HttpStatusCodes.OK, body: cancelled },
        {
          status: HttpStatusCodes.CONFLICT,
          body: {
            description: `Ticket '${ticket.id}' is cancelled at plan; a done or cancelled ticket cannot be cancelled`,
          },
        },
      ]);
      expect(stored).toEqual(cancelled);
    });

    it("should answer a late report of a cancelled ticket's run with 200, and change nothing", async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');
      const [run]: Types.RunSummary[] = ticket.runs;

      await API.updateTicket(ticket.id, { status: 'cancelled' }, headers);

      const cancelled: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        { status: 'succeeded', result: {} },
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id: run.id,
          ticket_id: ticket.id,
          station: 'plan',
          attempt: 1,
          status: 'failed',
          error: 'cancelled',
          finished: expect.any(String),
          created: expect.any(String),
          modified: expect.any(String),
        },
      });
      expect(stored).toEqual(cancelled);
    });

    const lates: LateCase[] = [
      {
        name: "close the App's pull request it reports",
        repository: 'Grey-Mother/forge',
        remote: { author: BOT_LOGIN },
        held: false,
        readable: true,
        closes: [{ state: 'closed' }],
      },
      {
        name: 'leave open a pull request a person opened',
        repository: 'Grey-Mother/forge',
        remote: { author: 'octocat' },
        held: false,
        readable: true,
        closes: [],
      },
      {
        name: "leave alone a pull request outside the ticket's repositories",
        repository: 'Grey-Mother/elsewhere',
        remote: { author: BOT_LOGIN },
        held: false,
        readable: true,
        closes: [],
      },
      {
        name: 'leave alone a pull request another live ticket holds',
        repository: 'Grey-Mother/forge',
        remote: { author: BOT_LOGIN },
        held: true,
        readable: true,
        closes: [],
      },
      {
        name: 'close nothing when GitHub cannot read the pull request',
        repository: 'Grey-Mother/forge',
        remote: { failRead: true },
        held: false,
        readable: true,
        closes: [],
      },
      {
        name: 'close nothing when its output cannot be read',
        repository: 'Grey-Mother/forge',
        remote: { author: BOT_LOGIN },
        held: false,
        readable: false,
        closes: [],
      },
    ];

    it.each(lates)(
      'should $name when the build a cancel ended reports succeeded late',
      async function ({ repository, remote, held, readable, closes }) {
        pull = Pipeline.newPullRequest(repository);
        githubFake.setPull(pull.repository, pull.number, remote);

        if (held) await Pipeline.inReview([pull]);

        const ticket: Types.Ticket = await Pipeline.cancelledWhileBuilding();
        const [, run]: Types.RunSummary[] = ticket.runs;
        const result: Record<string, unknown> = readable ? Pipeline.codeResultOf([pull]) : {};

        const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
          ticket.id,
          run.id,
          { status: 'succeeded', result },
        );

        const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
        const updates: (FakeBody | undefined)[] = updatesOfPull();
        const late: Record<string, unknown> = Pipeline.lateBuildOf(ticket, run, result);

        expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: late });
        expect(stored).toEqual(ticket);
        expect(updates).toEqual(closes);
      },
    );

    it('should close the pull requests of a late build once, though it reports again after a reopen', async function () {
      const ticket: Types.Ticket = await Pipeline.cancelledWhileBuilding();
      const [, run]: Types.RunSummary[] = ticket.runs;
      const result: Record<string, unknown> = Pipeline.codeResultOf([pull]);
      const report: Record<string, unknown> = { status: 'succeeded', result };

      const first: AxiosResponse<unknown> = await API.reportRun(ticket.id, run.id, report);

      githubFake.setPull(pull.repository, pull.number, { state: 'open' });

      const second: AxiosResponse<unknown> = await API.reportRun(ticket.id, run.id, report);
      const updates: (FakeBody | undefined)[] = updatesOfPull();
      const late: Record<string, unknown> = Pipeline.lateBuildOf(ticket, run, result);

      expect([
        { status: first.status, body: first.data },
        { status: second.status, body: second.data },
      ]).toEqual([
        { status: HttpStatusCodes.OK, body: late },
        { status: HttpStatusCodes.OK, body: late },
      ]);
      expect(updates).toEqual([{ state: 'closed' }]);
    });

    it('should put a ticket the pipeline moves at the top of its new column', async function () {
      const waiting: Types.Ticket = await Pipeline.atPlanApproval();
      const gate: string = Pipeline.openGateOf(waiting).id;
      const approved: number = Date.now();

      await API.decideGate(gate, { status: 'approved' }, headers);

      const moved: Types.Ticket = await Pipeline.getTicket(waiting.id);
      const after: number = Date.now();
      const { gate: _gate, ...rest }: Types.Ticket = waiting;
      const expected: Types.Ticket = {
        ...rest,
        status: 'in_progress',
        station: 'build',
        runs: [
          ...waiting.runs,
          {
            id: expect.any(String),
            station: 'build',
            status: 'requested',
            attempt: 1,
            created: expect.any(String),
          },
        ],
        gates: Pipeline.gatesAfter(waiting, 'approved'),
        rank: expect.any(Number),
        modified: expect.any(String),
      };

      const atTop: boolean = moved.rank <= -approved && moved.rank >= -after;

      expect({ moved, atTop }).toEqual({ moved: expected, atTop: true });
    });

    it('should reorder the Done column, and leave modified alone', async function () {
      const tag: string = uuid();
      const first: Types.Ticket = await Pipeline.doneTicket([tag]);
      const second: Types.Ticket = await Pipeline.doneTicket([tag]);
      const rank: number = second.rank - 1;

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        first.id,
        { rank },
        headers,
      );

      const { data: list }: AxiosResponse<Types.TicketList> = await API.listTickets(
        { tag, status: 'done', sort: 'rank', limit: Common.MAX_PAGE_SIZE },
        headers,
      );

      const ids: string[] = list.data.map(({ id }: Types.TicketSummary) => id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...first, rank },
      });
      expect(ids).toEqual([first.id, second.id]);
    });
  });

  describe('4xx', function () {
    it('should refuse to lower the risk without a reason with 400, and save nothing', async function () {
      const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R2');

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        ticket.id,
        { title: 'Remove the old checkout flag', risk: { level: 'R1' } },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: 'Lowering the risk from R2 to R1 needs a reason' },
      });
      expect(stored).toEqual(ticket);
    });

    it("should refuse a repository of another organization than the ticket's with 400, and save nothing", async function () {
      const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R2');

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        ticket.id,
        { repositories: ['grey-mother/agent', 'acme/billing'] },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description:
            "The ticket belongs to the organization 'grey-mother', so it cannot take a repository of another: acme/billing",
        },
      });
      expect(stored).toEqual(ticket);
    });

    const rejected: Rejected[] = [
      {
        name: 'a status a person cannot set',
        change: { status: 'done' },
        description:
          '["body/status should be equal to one of the allowed values [in_progress,waiting,cancelled]"]',
      },
      {
        name: 'the station',
        change: { station: 'build' },
        description: `["body should NOT have additional properties 'station'"]`,
      },
      {
        name: 'the key',
        change: { key: 'GM-1' },
        description: `["body should NOT have additional properties 'key'"]`,
      },
      {
        name: 'the creator',
        change: { user_id: uuid() },
        description: `["body should NOT have additional properties 'user_id'"]`,
      },
      {
        name: 'the gate',
        change: { gate: { id: uuid(), kind: 'plan_approval' } },
        description: `["body should NOT have additional properties 'gate'"]`,
      },
      {
        name: 'an empty title',
        change: { title: '' },
        description: '["body/title should NOT be shorter than 1 characters"]',
      },
      {
        name: 'no repositories',
        change: { repositories: [] },
        description: '["body/repositories should NOT have fewer than 1 items"]',
      },
      {
        name: 'no dod',
        change: { dod: [] },
        description: '["body/dod should NOT have fewer than 1 items"]',
      },
      {
        name: 'an empty risk reason',
        change: { risk: { level: 'R0', reason: '' } },
        description:
          '["body/risk.reason should NOT be shorter than 1 characters","body/risk.reason should match pattern \\"\\\\S\\""]',
      },
      {
        name: 'a risk reason of only whitespace',
        change: { risk: { level: 'R0', reason: '   ' } },
        description: '["body/risk.reason should match pattern \\"\\\\S\\""]',
      },
      {
        name: 'a risk reason over 500 characters',
        change: { risk: { level: 'R0', reason: 'x'.repeat(501) } },
        description: '["body/risk.reason should NOT be longer than 500 characters"]',
      },
      {
        name: 'a rank that is not a number',
        change: { rank: 'first' },
        description: '["body/rank should be number"]',
      },
      {
        name: 'a rank above 1e15',
        change: { rank: 1e16 },
        description: '["body/rank should be <= 1000000000000000"]',
      },
      {
        name: 'a rank below -1e15',
        change: { rank: -1e16 },
        description: '["body/rank should be >= -1000000000000000"]',
      },
    ];

    it.each(rejected)(
      'should reject $name with 400, and save nothing',
      async function ({ change, description }) {
        const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R1');

        const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
          ticket.id,
          { title: 'Remove the old checkout flag', ...change },
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });
        expect(stored).toEqual(ticket);
      },
    );

    it('should reject an empty body with 400', async function () {
      const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R1');

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        ticket.id,
        {},
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["body should NOT have fewer than 1 properties"]' },
      });
      expect(stored).toEqual(ticket);
    });

    it('should refuse to start a ticket already started with 409, and save none of its edits', async function () {
      const ticket: Types.Ticket = await Pipeline.createTicket('R1');

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        ticket.id,
        { title: 'Remove the old checkout flag', status: 'in_progress' },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${ticket.id}' is in_progress at plan; only a backlog or a stopped ticket can be started`,
        },
      });
      expect(stored).toEqual(ticket);
    });

    const unstoppable: UnstoppableCase[] = [
      {
        name: 'in the backlog',
        setup: (): Promise<Types.Ticket> => Pipeline.createBacklogTicket('R1'),
        state: 'ready at intake',
      },
      {
        name: 'at an open gate',
        setup: Pipeline.atPlanApproval,
        state: 'waiting at plan',
      },
      {
        name: 'that is stopped already',
        setup: async (): Promise<Types.Ticket> => {
          const ticket: Types.Ticket = await Pipeline.atBuild();

          await API.updateTicket(ticket.id, { status: 'waiting' }, headers);

          return ticket;
        },
        state: 'waiting at build',
      },
      {
        name: 'that failed',
        setup: async (): Promise<Types.Ticket> => {
          const ticket: Types.Ticket = await Pipeline.createTicket('R1');
          const retried: Types.Ticket = await Pipeline.fail(ticket, 'plan');
          const failed: Types.Ticket = await Pipeline.fail(retried, 'plan');

          return failed;
        },
        state: 'failed at plan',
      },
      {
        name: 'that waits for its checks',
        setup: async (): Promise<Types.Ticket> => {
          const ticket: Types.Ticket = await Pipeline.atBuild();
          const [, run]: Types.RunSummary[] = ticket.runs;
          const result: Record<string, unknown> = Pipeline.codeResultOf([pull]);

          githubFake.setPull(pull.repository, pull.number, {
            checks: { contexts: [checkRun('lint', null)] },
          });

          await API.reportRun(ticket.id, run.id, { status: 'succeeded', result });

          return ticket;
        },
        state: 'in_progress at build',
      },
      {
        name: 'that is done',
        setup: (): Promise<Types.Ticket> => Pipeline.doneTicket(),
        state: 'done at deploy',
      },
      {
        name: 'that is cancelled',
        setup: Pipeline.cancelledWhileBuilding,
        state: 'cancelled at build',
      },
    ];

    it.each(unstoppable)(
      'should refuse to stop a ticket $name with 409, and change nothing',
      async function ({ setup, state }) {
        const { id }: Types.Ticket = await setup();
        const before: Types.Ticket = await Pipeline.getTicket(id);

        const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
          id,
          { status: 'waiting' },
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(id);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.CONFLICT,
          body: { description: `Ticket '${id}' is ${state}; it has no agent run to stop` },
        });
        expect(stored).toEqual(before);
      },
    );

    it('should save none of the fields sent with a refused stop', async function () {
      const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R1');

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        ticket.id,
        { title: 'Remove the old checkout flag', status: 'waiting' },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${ticket.id}' is ready at intake; it has no agent run to stop`,
        },
      });
      expect(stored).toEqual(ticket);
    });

    it('should refuse to stop a ticket while forge merges it with 409, and still merge it', async function () {
      const waiting: Types.Ticket = await Pipeline.atCodeReview([pull]);
      const gate: string = Pipeline.openGateOf(waiting).id;
      const release: () => void = githubFake.holdMerges();

      const deciding: Promise<AxiosResponse<Types.Gate>> = API.decideGate(
        gate,
        { status: 'approved' },
        headers,
      );

      await vi.waitFor(() => expect(githubFake.mergesOf(pull)).toHaveLength(1));

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        waiting.id,
        { status: 'waiting' },
        headers,
      );

      release();
      await deciding;

      const merged: Types.Ticket = await Pipeline.getTicket(waiting.id);
      const state: Record<string, unknown> = Pipeline.stateOf(merged);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${waiting.id}' is merging; it cannot be stopped until the merge ends`,
        },
      });
      expect(state).toEqual({ status: 'done', station: 'deploy' });
    });

    it('should refuse to cancel a ticket while forge merges it with 409, and still merge it', async function () {
      const waiting: Types.Ticket = await Pipeline.atCodeReview([pull]);
      const gate: string = Pipeline.openGateOf(waiting).id;
      const release: () => void = githubFake.holdMerges();

      const deciding: Promise<AxiosResponse<Types.Gate>> = API.decideGate(
        gate,
        { status: 'approved' },
        headers,
      );

      await vi.waitFor(() => expect(githubFake.mergesOf(pull)).toHaveLength(1));

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        waiting.id,
        { status: 'cancelled' },
        headers,
      );

      release();
      await deciding;

      const merged: Types.Ticket = await Pipeline.getTicket(waiting.id);
      const { gate: _gate, ...rest }: Types.Ticket = waiting;
      const done: Types.Ticket = {
        ...rest,
        status: 'done',
        station: 'deploy',
        gates: Pipeline.gatesAfter(waiting, 'approved', [Pipeline.keyOf(pull)]),
        pull_requests: [Pipeline.shownPullRequestOf(pull, { merged: expect.any(String) })],
        rank: expect.any(Number),
        modified: expect.any(String),
      };

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${waiting.id}' is merging; it cannot be cancelled until the merge ends`,
        },
      });
      expect(merged).toEqual(done);
    });

    it('should refuse to cancel a ticket with a merged pull request with 409, and close nothing', async function () {
      const failing: Pipeline.PullRequestRef = Pipeline.newPullRequest();
      const waiting: Types.Ticket = await Pipeline.mergeFailed(pull, failing);

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        waiting.id,
        { status: 'cancelled' },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(waiting.id);
      const closes: FakeRequest[] = githubFake.requestsTo(
        'PATCH',
        failing.repository.toLowerCase(),
        failing.number,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${waiting.id}' has a merged pull request; it cannot be cancelled`,
        },
      });
      expect(stored).toEqual(waiting);
      expect(closes).toEqual([]);
    });

    const refusedDone: Refused[] = [
      {
        name: 'cancel it',
        change: { status: 'cancelled' },
        description: (id: string): string =>
          `Ticket '${id}' is done at deploy; a done or cancelled ticket cannot be cancelled`,
      },
      {
        name: 'start it',
        change: { status: 'in_progress' },
        description: (id: string): string =>
          `Ticket '${id}' is done at deploy; only a backlog or a stopped ticket can be started`,
      },
      {
        name: 'edit it',
        change: { title: 'Remove the old checkout flag', rank: 1 },
        description: (id: string): string => `Ticket '${id}' is done; only its rank can change`,
      },
      {
        name: 'lower its risk without a reason',
        change: { risk: { level: 'R0' } },
        description: (id: string): string => `Ticket '${id}' is done; only its rank can change`,
      },
    ];

    it.each(refusedDone)(
      'should refuse to $name once done with 409',
      async function ({ change, description }) {
        const done: Types.Ticket = await Pipeline.doneTicket();

        const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
          done.id,
          change,
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(done.id);
        const expected: string = description(done.id);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.CONFLICT,
          body: { description: expected },
        });
        expect(stored).toEqual(done);
      },
    );

    const refusedCancelled: Refused[] = [
      {
        name: 'edit it',
        change: { tags: ['cleanup'] },
        description: (id: string): string =>
          `Ticket '${id}' is cancelled; only its rank can change`,
      },
      {
        name: 'cancel it again',
        change: { status: 'cancelled' },
        description: (id: string): string =>
          `Ticket '${id}' is cancelled at intake; a done or cancelled ticket cannot be cancelled`,
      },
    ];

    it.each(refusedCancelled)(
      'should refuse to $name once cancelled with 409',
      async function ({ change, description }) {
        const ticket: Types.Ticket = await Pipeline.createBacklogTicket('R1');

        await API.updateTicket(ticket.id, { status: 'cancelled' }, headers);

        const cancelled: Types.Ticket = await Pipeline.getTicket(ticket.id);
        const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
          ticket.id,
          change,
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
        const expected: string = description(ticket.id);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.CONFLICT,
          body: { description: expected },
        });
        expect(stored).toEqual(cancelled);
      },
    );

    it('should return 404 for a ticket that does not exist', async function () {
      const ticketId: string = uuid();

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        ticketId,
        { title: 'Remove the old checkout flag' },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticketId}' does not exist` },
      });
    });

    it('should reject a missing x-request-id with 400', async function () {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest }: Record<string, string> = headers;

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        uuid(),
        { title: 'Remove the old checkout flag' },
        rest,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });
  });
});

describe('GET /v1/tickets?sort=rank', function () {
  let headers: Record<string, string>;
  let tickets: Types.Ticket[];
  let tag: string;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    tag = uuid();
    tickets = [];

    // NOTE: one after the other, so each new one is at the top
    for (let count: number = 0; count < 3; count++) {
      const created: Types.Ticket = await Pipeline.createBacklogTicket('R1', [tag]);

      tickets.push(created);
    }
  });

  // NOTE: the ids of the tagged tickets, as one page of the list orders them
  async function listIds(params: Record<string, unknown> = {}): Promise<string[]> {
    const { data: list }: AxiosResponse<Types.TicketList> = await API.listTickets(
      { tag, sort: 'rank', ...params },
      headers,
    );

    const ids: string[] = list.data.map(({ id }: Types.TicketSummary) => id);

    return ids;
  }

  it('should list the newest ticket at the top', async function () {
    const [first, second, third]: Types.Ticket[] = tickets;

    const ids: string[] = await listIds();

    expect(ids).toEqual([third.id, second.id, first.id]);
  });

  it('should put a ticket where it was dropped: between its two new neighbours', async function () {
    const [first, second, third]: Types.Ticket[] = tickets;
    const rank: number = (third.rank + second.rank) / 2;

    await API.updateTicket(first.id, { rank }, headers);

    const ids: string[] = await listIds();

    expect(ids).toEqual([third.id, first.id, second.id]);
  });

  it('should page through the order without repeating or skipping a ticket, ties ordered by id', async function () {
    const [first, second, third]: Types.Ticket[] = tickets;
    const tied: string[] = [first.id, second.id].toSorted();

    await API.updateTicket(first.id, { rank: second.rank }, headers);

    const firstPage: string[] = await listIds({ page: 1, limit: 2 });
    const secondPage: string[] = await listIds({ page: 2, limit: 2 });

    expect([firstPage, secondPage]).toEqual([[third.id, tied[0]], [tied[1]]]);
  });
});
