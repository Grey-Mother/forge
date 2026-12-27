import {
  shownPullRequestOf,
  PullRequestRef,
  newPullRequest,
  reviewResultOf,
  decidedGateOf,
  atCodeReview,
  codeResultOf,
  createTicket,
  openGateOf,
  inReview,
  getTicket,
  atBuild,
  stateOf,
  succeed,
  headers,
} from '../utils/pipeline';
import { OpenGate, RunSummary, Ticket } from '../../src/servers/tickets/tickets.types';
import githubFake, { FakePullRequest } from '../utils/github';
import { deliver, pullRequestEvent } from '../utils/hooks';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import { randomUUID as uuid } from 'crypto';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import DB from '../utils/db';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('Merging a ticket', function () {
  // NOTE: the running forge's RUN_MERGE_TIMEOUT, read from the same .env
  const mergeTimeout: number = Number(process.env.RUN_MERGE_TIMEOUT);

  let headers: Record<string, string>;
  let userId: string;
  let pull: PullRequestRef;
  let other: PullRequestRef;
  let login: string;

  // NOTE: pull request rows are read from the database where the ticket does not show enough

  beforeEach(function () {
    githubFake.reset();

    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    pull = newPullRequest();
    other = newPullRequest('Grey-Mother/agent');
    login = `octocat-${uuid()}`;
  });

  it('should squash-merge an R0 ticket once its review approves, and finish it at deploy', async function () {
    const created: Ticket = await atBuild();
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull]));
    const { title }: FakePullRequest = githubFake.getPullState(pull.repository, pull.number);
    const reviewed: Ticket = await succeed(built, 'review', reviewResultOf([pull]));

    expect(stateOf(reviewed)).toEqual({ status: 'done', station: 'deploy' });
    expect(githubFake.mergesOf(pull)).toEqual([
      { merge_method: 'squash', commit_title: title, sha: 'a'.repeat(40) },
    ]);
    expect(reviewed.pull_requests).toEqual([
      shownPullRequestOf(pull, { merged: expect.any(String) }),
    ]);
  });

  it('should not merge an R0 run of two pull requests when its review approves only one', async function () {
    const created: Ticket = await atBuild();
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull, other]));
    const reviewed: Ticket = await succeed(built, 'review', reviewResultOf([pull]));

    expect(stateOf(reviewed)).toEqual({ status: 'waiting', station: 'review' });
    expect([githubFake.mergesOf(pull), githubFake.mergesOf(other)]).toEqual([[], []]);
  });

  it('should merge an R1 ticket once a person approves its code_review, read from GET ticket', async function () {
    const waiting: Ticket = await atCodeReview([pull]);
    const { data: read }: AxiosResponse<Ticket> = await API.getTicketById(waiting.id, headers);
    const gate: OpenGate = openGateOf(read);

    expect(githubFake.mergesOf(pull)).toEqual([]);

    const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
      gate.id,
      { status: 'approved' },
      headers,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: decidedGateOf(read, gate, 'approved', userId),
    });

    expect(stateOf(await getTicket(waiting.id))).toEqual({
      status: 'done',
      station: 'deploy',
    });

    expect(githubFake.mergesOf(pull)).toHaveLength(1);
  });

  it('should reopen code_review when a merge fails, and merge only the rest once a person approves it', async function () {
    const created: Ticket = await atBuild();
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull, other]));

    githubFake.setPull(other.repository, other.number, {
      failMerge: { status: HttpStatusCodes.METHOD_NOT_ALLOWED, message: 'Required status check' },
    });

    const failed: Ticket = await succeed(built, 'review', reviewResultOf([pull, other]));
    const gate: OpenGate = openGateOf(failed);

    expect(stateOf(failed)).toEqual({ status: 'waiting', station: 'review', gate });
    expect(gate.kind).toBe('code_review');
    expect(failed.pull_requests).toEqual([
      shownPullRequestOf(other, { merge_error: 'Required status check' }),
      shownPullRequestOf(pull, { merged: expect.any(String) }),
    ]);

    githubFake.setPull(other.repository, other.number, { failMerge: undefined });

    await API.decideGate(gate.id, { status: 'approved' }, headers);

    expect(stateOf(await getTicket(created.id))).toEqual({
      status: 'done',
      station: 'deploy',
    });

    expect(githubFake.mergesOf(pull)).toHaveLength(1);
    expect(githubFake.mergesOf(other)).toHaveLength(2);
    expect(await DB.getPullRequest(other)).toMatchObject({
      merged: expect.any(Number),
      merge_error: null,
    });
  });

  it('should not merge an R0 pull request a person opened, and open code_review with why', async function () {
    const created: Ticket = await atBuild();
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull]));

    githubFake.setPull(pull.repository, pull.number, { author: 'octocat' });

    const refused: Ticket = await succeed(built, 'review', reviewResultOf([pull]));
    const gate: OpenGate = openGateOf(refused);

    expect(stateOf(refused)).toEqual({ status: 'waiting', station: 'review', gate });
    expect(gate.kind).toBe('code_review');
    expect(githubFake.mergesOf(pull)).toEqual([]);
    expect(refused.pull_requests).toEqual([
      shownPullRequestOf(pull, { merge_error: 'not opened by the forge App' }),
    ]);
  });

  it('should cancel a ticket whose code_review is rejected and close its unmerged pull requests', async function () {
    const waiting: Ticket = await atCodeReview([pull, other]);
    const gate: OpenGate = openGateOf(waiting);

    // NOTE: merged by hand already, so it is not closed
    await deliver(pullRequestEvent(pull, login));

    const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
      gate.id,
      { status: 'rejected' },
      headers,
    );

    const closes: unknown[] = [pull, other].map(({ repository, number }) =>
      githubFake
        .requestsTo('PATCH', repository.toLowerCase(), number)
        .map(({ body: sent }) => sent),
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: decidedGateOf(waiting, gate, 'rejected', userId),
    });

    expect(stateOf(await getTicket(waiting.id))).toEqual({
      status: 'cancelled',
      station: 'review',
    });

    expect(closes).toEqual([[], [{ state: 'closed' }]]);
    expect(githubFake.getPullState(other.repository, other.number).state).toBe('closed');
  });

  it("should clear the merge error of a cancelled ticket's pull request that a new run reports", async function () {
    githubFake.setPull(pull.repository, pull.number, { author: 'octocat' });

    const created: Ticket = await atBuild();
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull]));
    const refused: Ticket = await succeed(built, 'review', reviewResultOf([pull]));
    const gate: OpenGate = openGateOf(refused);

    await API.decideGate(gate.id, { status: 'rejected' }, headers);

    const next: Ticket = await atBuild();
    const taken: Ticket = await succeed(next, 'code', codeResultOf([pull]));

    expect(taken.pull_requests).toEqual([shownPullRequestOf(pull)]);
  });

  it("should drop forge's own merge result when the hook finished the ticket first", async function () {
    const waiting: Ticket = await atCodeReview([pull]);
    const gate: OpenGate = openGateOf(waiting);
    const release: () => void = githubFake.holdMerges();

    const deciding: Promise<AxiosResponse> = API.decideGate(
      gate.id,
      { status: 'approved' },
      headers,
    );

    await vi.waitFor(() => expect(githubFake.mergesOf(pull)).toHaveLength(1));

    const hooked: AxiosResponse = await deliver(pullRequestEvent(pull, login));
    const finished: Ticket = await getTicket(waiting.id);

    release();

    const decided: AxiosResponse = await deciding;

    expect([
      { status: hooked.status, body: hooked.data },
      { status: decided.status, body: decided.data },
    ]).toEqual([
      { status: HttpStatusCodes.OK, body: 'OK' },
      {
        status: HttpStatusCodes.OK,
        body: decidedGateOf(waiting, gate, 'approved', userId),
      },
    ]);

    expect(stateOf(finished)).toEqual({ status: 'done', station: 'deploy' });
    expect(await getTicket(waiting.id)).toEqual(finished);
  });

  it('should merge again, once, a ticket left waiting for its merge past RUN_MERGE_TIMEOUT', async function () {
    const created: Ticket = await atBuild();
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull, other]));
    const reviewRun: RunSummary = built.runs[built.runs.length - 1];

    // NOTE: through the database: no API leaves a ticket merge-pending, as a crash before merging
    await DB.succeedRun(reviewRun.id);
    await DB.backdateTicket(created.id, mergeTimeout + 1_000);

    await vi.waitFor(
      async () => expect(stateOf(await getTicket(created.id))).toMatchObject({ status: 'done' }),
      { timeout: 10_000, interval: 250 },
    );

    expect(stateOf(await getTicket(created.id))).toEqual({
      status: 'done',
      station: 'deploy',
    });

    expect([githubFake.mergesOf(pull), githubFake.mergesOf(other)]).toEqual([
      [
        {
          merge_method: 'squash',
          sha: 'a'.repeat(40),
          commit_title: githubFake.getPullState(pull.repository, pull.number).title,
        },
      ],
      [
        {
          merge_method: 'squash',
          sha: 'a'.repeat(40),
          commit_title: githubFake.getPullState(other.repository, other.number).title,
        },
      ],
    ]);
  });
});

describe('Merging again a ticket approved on GitHub', function () {
  it('should hold it to the approved commit after a crash, until a person decides in forge', async function () {
    const pull: PullRequestRef = newPullRequest();
    const reviewing: Ticket = await inReview([pull]);
    const reviewRun: RunSummary = reviewing.runs[reviewing.runs.length - 1];
    const mergeTimeout: number = Number(process.env.RUN_MERGE_TIMEOUT);

    // NOTE: through the database: no API leaves a ticket merge-pending, as a crash before merging
    await DB.setApproved(pull, 'b'.repeat(40));
    await DB.succeedRun(reviewRun.id);
    await DB.backdateTicket(reviewing.id, mergeTimeout + 1_000);

    const refused: Ticket = await vi.waitFor(
      async () => {
        const read: Ticket = await getTicket(reviewing.id);

        expect(stateOf(read)).toMatchObject({ status: 'waiting', gate: { kind: 'code_review' } });

        return read;
      },
      { timeout: 10_000, interval: 250 },
    );

    expect(refused.pull_requests[0].merge_error).toBe(
      'commits were pushed after it was approved on GitHub',
    );
    expect(githubFake.mergesOf(pull)).toEqual([]);

    await API.decideGate(openGateOf(refused).id, { status: 'approved' }, headers());

    expect(stateOf(await getTicket(refused.id))).toEqual({ status: 'done', station: 'deploy' });
    expect(await DB.getPullRequest(pull)).toMatchObject({ approved_sha: null });
  });
});

describe('Raising risk from a run', function () {
  let pull: PullRequestRef;

  beforeEach(function () {
    pull = newPullRequest();
  });

  it('should open plan_approval when an R1 plan reports R2', async function () {
    const created: Ticket = await createTicket('R1');
    const result: Record<string, unknown> = {
      title: 'Remove the flag',
      repos: [],
      plan_md: '## Goal',
      risk: { level: 'R2', reason: 'touches billing' },
    };

    const planned: Ticket = await succeed(created, 'plan', result);

    expect({ ...stateOf(planned), risk: planned.risk }).toEqual({
      status: 'waiting',
      station: 'plan',
      gate: { id: expect.any(String), kind: 'plan_approval', created: expect.any(String) },
      risk: { level: 'R2', reason: 'raised by the plan agent: touches billing' },
    });
  });

  it('should raise an R0 ticket to R1 when its plan changes a repository it was not sent with', async function () {
    const created: Ticket = await createTicket('R0');
    const result: Record<string, unknown> = {
      title: 'Remove the flag',
      repositories: ['Grey-Mother/forge', 'Grey-Mother/forge-ui'],
      plan_md: '## Goal',
    };

    const planned: Ticket = await succeed(created, 'plan', result);

    expect({ ...stateOf(planned), risk: planned.risk }).toEqual({
      status: 'in_progress',
      station: 'build',
      risk: {
        level: 'R1',
        reason:
          'raised by forge: the plan changes Grey-Mother/forge-ui, which the ticket was not sent with',
      },
    });
  });

  it('should open code_review instead of merging when an R0 review reports R1', async function () {
    const created: Ticket = await atBuild();
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull]));
    const result: Record<string, unknown> = {
      ...reviewResultOf([pull]),
      risk: { level: 'R1', reason: 'changes a public API' },
    };

    const reviewed: Ticket = await succeed(built, 'review', result);
    const runs: string[] = reviewed.runs.map(
      ({ station, status }: RunSummary) => `${station}:${status}`,
    );

    expect({ ...stateOf(reviewed), risk: reviewed.risk, runs }).toEqual({
      status: 'waiting',
      station: 'review',
      gate: { id: expect.any(String), kind: 'code_review', created: expect.any(String) },
      risk: { level: 'R1', reason: 'raised by the review agent: changes a public API' },
      runs: ['plan:succeeded', 'build:succeeded', 'review:succeeded'],
    });

    expect(githubFake.mergesOf(pull)).toEqual([]);
  });
});
