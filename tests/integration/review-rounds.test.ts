import { RunSummary, RiskLevel, OpenGate, Ticket } from '../../src/servers/tickets/tickets.types';
import { deliver, pullRequestEvent } from '../utils/hooks';
import githubFake, { checkRun, review } from '../utils/github';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import API from '../utils/api';
import { vi } from 'vitest';
import DB from '../utils/db';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('A review that asks for changes (REVIEW_MAX_ROUNDS is 2)', function () {
  const WAIT: { timeout: number; interval: number } = { timeout: 10_000, interval: 200 };
  // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read GitHub
  const SWEPT: number = 2_500;
  const RUNNING_OVERDUE: number = Number(process.env.RUN_RUNNING_TIMEOUT) + 60_000;
  const FIRST: string[] = ['plan', 'build', 'review'];
  const ROUND: string[] = ['build', 'review'];
  const AT_GATE: Record<string, unknown> = {
    status: 'waiting',
    station: 'review',
    gate: { id: expect.any(String), kind: 'code_review', created: expect.any(String) },
  };

  let pull: Pipeline.PullRequestRef;
  let other: Pipeline.PullRequestRef;

  function stationsOf({ runs }: Ticket): string[] {
    const stations: string[] = runs.map(({ station }) => station);

    return stations;
  }

  async function sweep(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, SWEPT));
  }

  // NOTE: the ticket once a sweep moved it to these stations
  async function reaches(id: string, stations: string[]): Promise<Ticket> {
    const moved: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Pipeline.getTicket(id);

      expect(stationsOf(read)).toEqual(stations);

      return read;
    }, WAIT);

    return moved;
  }

  async function inReview(level: RiskLevel): Promise<Ticket> {
    const created: Ticket = await Pipeline.createTicket(level);
    const planned: Ticket = await Pipeline.succeed(created, 'plan');
    const reviewing: Ticket = await build(planned);

    return reviewing;
  }

  async function build(building: Ticket): Promise<Ticket> {
    const result: Record<string, unknown> = Pipeline.codeResultOf([pull]);
    const reviewing: Ticket = await Pipeline.succeed(building, 'code', result);

    return reviewing;
  }

  async function refuse(reviewing: Ticket): Promise<Ticket> {
    const result: Record<string, unknown> = Pipeline.reviewResultOf([pull], 'request_changes');
    const next: Ticket = await Pipeline.succeed(reviewing, 'review', result);

    return next;
  }

  // NOTE: a ticket whose first review asked for changes, with its fix build requested
  async function refusedOnce(level: RiskLevel): Promise<Ticket> {
    const reviewing: Ticket = await inReview(level);
    const fixing: Ticket = await refuse(reviewing);

    return fixing;
  }

  // NOTE: a fix build and the review that refuses it again
  async function refuseAgain(fixing: Ticket): Promise<Ticket> {
    const reviewing: Ticket = await build(fixing);
    const next: Ticket = await refuse(reviewing);

    return next;
  }

  // NOTE: a ticket whose two rounds are used up, waiting at its code_review gate
  async function refusedThrice(): Promise<Ticket> {
    const first: Ticket = await refusedOnce('R0');
    const second: Ticket = await refuseAgain(first);
    const waiting: Ticket = await refuseAgain(second);

    return waiting;
  }

  async function approveGate(ticket: Ticket): Promise<Ticket> {
    const { id }: OpenGate = Pipeline.openGateOf(ticket);
    const sent: Record<string, string> = Pipeline.headers();

    await API.decideGate(id, { status: 'approved' }, sent);

    const next: Ticket = await Pipeline.getTicket(ticket.id);

    return next;
  }

  beforeEach(function () {
    pull = Pipeline.newPullRequest();
    other = Pipeline.newPullRequest('Grey-Mother/agent');
  });

  it.each<{ level: RiskLevel; next: Record<string, unknown>; merges: number }>([
    { level: 'R0', next: { status: 'done', station: 'deploy' }, merges: 1 },
    { level: 'R1', next: AT_GATE, merges: 0 },
  ])(
    'should fix it on $level with nobody asked, review it again, and go on as usual once approved',
    async function ({ level, next, merges }) {
      const fixing: Ticket = await refusedOnce(level);

      expect(Pipeline.stateOf(fixing)).toEqual({ status: 'in_progress', station: 'build' });
      expect(stationsOf(fixing)).toEqual([...FIRST, 'build']);
      expect(fixing.gates).toEqual([]);

      const reviewing: Ticket = await build(fixing);

      expect(Pipeline.stateOf(reviewing)).toEqual({ status: 'in_progress', station: 'review' });

      const result: Record<string, unknown> = Pipeline.reviewResultOf([pull]);
      const approved: Ticket = await Pipeline.succeed(reviewing, 'review', result);

      expect(Pipeline.stateOf(approved)).toEqual(next);
      expect(stationsOf(approved)).toEqual([...FIRST, ...ROUND]);
      expect(githubFake.mergesOf(pull)).toHaveLength(merges);
    },
  );

  it('should wait at a gate after two rounds, start no build there, and merge only once a person approves', async function () {
    const waiting: Ticket = await refusedThrice();
    const stations: string[] = [...FIRST, ...ROUND, ...ROUND];

    expect(Pipeline.stateOf(waiting)).toEqual(AT_GATE);
    expect(stationsOf(waiting)).toEqual(stations);

    githubFake.setPull(pull.repository, pull.number, { mergeable: 'CONFLICTING' });

    const held: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Pipeline.getTicket(waiting.id);

      expect(read.pull_requests[0]).toMatchObject({
        conflicts_with: 'main',
        merge_error: 'it conflicts with its base branch main',
      });

      return read;
    }, WAIT);

    expect(Pipeline.stateOf(held)).toEqual(Pipeline.stateOf(waiting));
    expect(stationsOf(held)).toEqual(stations);
    expect(githubFake.mergesOf(pull)).toEqual([]);

    githubFake.setPull(pull.repository, pull.number, { mergeable: 'MERGEABLE' });

    await vi.waitFor(async () => {
      const read: Ticket = await Pipeline.getTicket(waiting.id);

      expect(read.pull_requests[0]).not.toHaveProperty('conflicts_with');
    }, WAIT);

    const done: Ticket = await approveGate(held);

    expect(Pipeline.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
    expect(githubFake.mergesOf(pull)).toHaveLength(1);
  });

  it.each<{ name: string; ask: (waiting: Ticket) => Promise<void> }>([
    {
      name: 'in forge',
      ask: async (waiting) => {
        const { id }: OpenGate = Pipeline.openGateOf(waiting);
        const sent: Record<string, string> = Pipeline.headers();

        await API.decideGate(id, { status: 'changes_requested', comment: 'Rename it' }, sent);
      },
    },
    {
      name: 'on GitHub',
      ask: async () => {
        githubFake.setPull(pull.repository, pull.number, {
          reviews: [review('CHANGES_REQUESTED', { body: 'Rename it' })],
        });
      },
    },
  ])('should have two rounds again once a person asks for changes $name', async function ({ ask }) {
    const waiting: Ticket = await refusedThrice();
    const stations: string[] = stationsOf(waiting);

    await ask(waiting);

    const asked: Ticket = await reaches(waiting.id, [...stations, 'build']);
    const first: Ticket = await refuseAgain(asked);
    const second: Ticket = await refuseAgain(first);
    const last: Ticket = await refuseAgain(second);

    expect(Pipeline.stateOf(first)).toEqual({ status: 'in_progress', station: 'build' });
    expect(Pipeline.stateOf(second)).toEqual({ status: 'in_progress', station: 'build' });
    expect(Pipeline.stateOf(last)).toEqual(AT_GATE);
    expect(stationsOf(last)).toEqual([...stations, ...ROUND, ...ROUND, ...ROUND]);
  });

  it.each<{ name: string; toResult: () => Record<string, unknown> }>([
    {
      name: 'only comments',
      toResult: () => Pipeline.reviewResultOf([pull, other], 'comment'),
    },
    {
      name: 'leaves one out',
      toResult: () => Pipeline.reviewResultOf([pull], 'request_changes'),
    },
  ])('should wait at a gate on R0 when the review $name', async function ({ toResult }) {
    const reviewing: Ticket = await Pipeline.inReview([pull, other]);
    const result: Record<string, unknown> = toResult();
    const waiting: Ticket = await Pipeline.succeed(reviewing, 'review', result);

    expect(Pipeline.stateOf(waiting)).toEqual(AT_GATE);
    expect(stationsOf(waiting)).toEqual(FIRST);
    expect(githubFake.mergesOf(pull)).toEqual([]);
    expect(githubFake.mergesOf(other)).toEqual([]);
  });

  it('should not count the builds that fix failed checks as rounds, nor start the count again', async function () {
    const fixing: Ticket = await refusedOnce('R0');

    githubFake.setPull(pull.repository, pull.number, {
      checks: { contexts: [checkRun('lint', 'FAILURE')] },
    });

    const red: Ticket = await build(fixing);

    expect(stationsOf(red)).toEqual([...FIRST, 'build', 'build']);

    githubFake.setPull(pull.repository, pull.number, { checks: { contexts: [checkRun('lint')] } });

    const second: Ticket = await refuseAgain(red);

    expect(stationsOf(second)).toEqual([...FIRST, 'build', ...ROUND, 'build']);

    const waiting: Ticket = await refuseAgain(second);

    expect(Pipeline.stateOf(waiting)).toEqual(AT_GATE);
  });

  it('should hold the build at a budget gate over the cap, and count it once approved', async function () {
    const reviewing: Ticket = await inReview('R0');
    const result: Record<string, unknown> = Pipeline.reviewResultOf([pull], 'request_changes');
    const held: Ticket = await Pipeline.succeedOverCap(reviewing, 'review', result);

    expect(Pipeline.stateOf(held)).toMatchObject({
      status: 'waiting',
      station: 'build',
      gate: { kind: 'budget' },
    });
    expect(stationsOf(held)).toEqual(FIRST);

    const fixing: Ticket = await approveGate(held);

    expect(stationsOf(fixing)).toEqual([...FIRST, 'build']);

    const second: Ticket = await refuseAgain(fixing);
    const waiting: Ticket = await refuseAgain(second);

    expect(stationsOf(waiting)).toEqual([...FIRST, ...ROUND, ...ROUND]);
    expect(Pipeline.stateOf(waiting)).toEqual(AT_GATE);
  });

  it('should start one build when the same report is sent twice at once, and again later', async function () {
    const reviewing: Ticket = await inReview('R0');
    const { id }: RunSummary = reviewing.runs[2];
    const body: Record<string, unknown> = {
      status: 'succeeded',
      result: Pipeline.reviewResultOf([pull], 'request_changes'),
    };

    const answers: AxiosResponse<unknown>[] = await Promise.all([
      API.reportRun(reviewing.id, id, body),
      API.reportRun(reviewing.id, id, body),
    ]);

    answers.push(await API.reportRun(reviewing.id, id, body));

    const fixing: Ticket = await Pipeline.getTicket(reviewing.id);

    expect(answers.map(({ status }) => status)).toEqual([
      HttpStatusCodes.OK,
      HttpStatusCodes.OK,
      HttpStatusCodes.OK,
    ]);
    expect(stationsOf(fixing)).toEqual([...FIRST, 'build']);
  });

  it('should finish the ticket when it is merged on GitHub during a fix build', async function () {
    const fixing: Ticket = await refusedOnce('R0');

    await deliver(pullRequestEvent(pull, `octocat-${randomUUID()}`));

    const done: Ticket = await Pipeline.getTicket(fixing.id);

    expect(Pipeline.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
  });

  it('should cancel the ticket during a fix build', async function () {
    const fixing: Ticket = await refusedOnce('R0');

    await API.updateTicket(fixing.id, { status: 'cancelled' }, Pipeline.headers());

    const cancelled: Ticket = await Pipeline.getTicket(fixing.id);

    expect(Pipeline.stateOf(cancelled)).toEqual({ status: 'cancelled', station: 'build' });
    expect(stationsOf(cancelled)).toEqual([...FIRST, 'build']);
  });

  it('should run a fix build that timed out again, in the same round', async function () {
    const fixing: Ticket = await refusedOnce('R0');
    const { id }: RunSummary = fixing.runs[3];

    await API.reportRun(fixing.id, id, { status: 'running' });
    // NOTE: no API moves when a run started
    await DB.backdateRun(id, RUNNING_OVERDUE, ['modified']);

    const retried: Ticket = await reaches(fixing.id, [...FIRST, 'build', 'build']);
    const second: Ticket = await refuseAgain(retried);

    expect(Pipeline.stateOf(second)).toEqual({ status: 'in_progress', station: 'build' });

    const waiting: Ticket = await refuseAgain(second);

    expect(Pipeline.stateOf(waiting)).toEqual(AT_GATE);
  });

  it('should leave a ticket that waits at review with no gate alone until Start opens its gate', async function () {
    const waiting: Ticket = await refusedThrice();

    // NOTE: such a ticket was stored before the rounds existed; no API makes one now
    await DB.deleteOpenGate(waiting.id);
    await sweep();

    const stuck: Ticket = await Pipeline.getTicket(waiting.id);

    expect(Pipeline.stateOf(stuck)).toEqual({ status: 'waiting', station: 'review' });
    expect(stationsOf(stuck)).toEqual(stationsOf(waiting));

    await API.updateTicket(waiting.id, { status: 'in_progress' }, Pipeline.headers());

    const started: Ticket = await Pipeline.getTicket(waiting.id);

    expect(Pipeline.stateOf(started)).toEqual(AT_GATE);
    expect(stationsOf(started)).toEqual(stationsOf(waiting));
  });
});
