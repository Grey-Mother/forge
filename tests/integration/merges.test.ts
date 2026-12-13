import { OpenGate, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { atCodeReview, codeResultOf, createTicket, getTicket } from '../utils/pipeline';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { newPullRequest, openGateOf, PullRequestRef } from '../utils/pipeline';
import { deleteDeliveries, deliver, pullRequestEvent } from '../utils/hooks';
import { reviewResultOf, stateOf, succeed } from '../utils/pipeline';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import { AxiosResponse } from 'axios';
import GitHub from '../utils/github';
import API from '../utils/api';
import DB from '../utils/db';

beforeAll(async function () {
  await GitHub.serve();
});

afterAll(async function () {
  await API.deleteCreatedTickets();
  await deleteDeliveries();
  await DB.close();
  await GitHub.stop();
});

describe('Merging a ticket', function () {
  // NOTE: the running forge's RUN_MERGE_TIMEOUT, read from the same .env
  const mergeTimeout: number = Number(process.env.RUN_MERGE_TIMEOUT);

  let headers: Record<string, string>;
  let userId: string;
  let pull: PullRequestRef;
  let other: PullRequestRef;
  let login: string;

  // NOTE: GitHub's merge calls for a pull request, by the path forge calls with the repo lower-cased
  function mergesOf({ repo, number }: PullRequestRef): unknown[] {
    const bodies: unknown[] = GitHub.requestsTo('PUT', repo.toLowerCase(), number, '/merge').map(
      ({ body }) => body,
    );

    return bodies;
  }

  // NOTE: the pull request's row; no API returns pull requests
  async function rowOf({ repo, number }: PullRequestRef): Promise<PullRequestRow | undefined> {
    const row: PullRequestRow | undefined = await DB.getPullRequest(repo.toLowerCase(), number);

    return row;
  }

  beforeEach(function () {
    GitHub.reset();

    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    pull = newPullRequest();
    other = newPullRequest('Grey-Mother/agent');
    login = `octocat-${uuid()}`;
  });

  it('should squash-merge an R0 ticket once its review approves, and finish it at deploy', async function () {
    const created: Ticket = await createTicket('R0');
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull]));
    const { title } = GitHub.getPullState(pull.repo, pull.number);

    const reviewed: Ticket = await succeed(built, 'review', reviewResultOf([pull]));

    expect(stateOf(reviewed)).toEqual({ status: 'done', station: 'deploy', gate: null });
    expect(mergesOf(pull)).toEqual([{ merge_method: 'squash', commit_title: title }]);
    expect(await rowOf(pull)).toMatchObject({ merged: expect.any(Number), merge_error: null });
  });

  it('should not merge an R0 run of two pull requests when its review approves only one', async function () {
    const created: Ticket = await createTicket('R0');
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull, other]));

    const reviewed: Ticket = await succeed(built, 'review', reviewResultOf([pull]));

    expect(stateOf(reviewed)).toEqual({ status: 'waiting', station: 'review', gate: null });
    expect([mergesOf(pull), mergesOf(other)]).toEqual([[], []]);
  });

  it('should merge an R1 ticket once a person approves its code_review, read from GET ticket', async function () {
    const waiting: Ticket = await atCodeReview([pull]);
    const { data: read } = await API.getTicketById(waiting.id, headers);
    const gate: OpenGate = openGateOf(read);

    expect(mergesOf(pull)).toEqual([]);

    const { status, data: body } = await API.decideGate(gate.id, { status: 'approved' }, headers);

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: expect.objectContaining({ id: gate.id, status: 'approved', decided_by: userId }),
    });

    expect(stateOf(await getTicket(waiting.id))).toEqual({
      status: 'done',
      station: 'deploy',
      gate: null,
    });

    expect(mergesOf(pull)).toHaveLength(1);
  });

  it('should reopen code_review when a merge fails, and merge only the rest once a person approves it', async function () {
    const created: Ticket = await createTicket('R0');
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull, other]));

    GitHub.setPull(other.repo, other.number, {
      failMerge: { status: HttpStatusCodes.METHOD_NOT_ALLOWED, message: 'Required status check' },
    });

    const failed: Ticket = await succeed(built, 'review', reviewResultOf([pull, other]));
    const gate: OpenGate = openGateOf(failed);

    expect(stateOf(failed)).toEqual({ status: 'waiting', station: 'review', gate });
    expect(gate.kind).toBe('code_review');
    expect(await rowOf(pull)).toMatchObject({ merged: expect.any(Number), merge_error: null });
    expect(await rowOf(other)).toMatchObject({
      merged: null,
      merge_error: expect.stringContaining('Required status check'),
    });

    GitHub.setPull(other.repo, other.number, { failMerge: undefined });

    await API.decideGate(gate.id, { status: 'approved' }, headers);

    expect(stateOf(await getTicket(created.id))).toEqual({
      status: 'done',
      station: 'deploy',
      gate: null,
    });

    expect(mergesOf(pull)).toHaveLength(1);
    expect(mergesOf(other)).toHaveLength(2);
    expect(await rowOf(other)).toMatchObject({ merged: expect.any(Number), merge_error: null });
  });

  it('should cancel a ticket whose code_review is rejected and close its unmerged pull requests', async function () {
    const waiting: Ticket = await atCodeReview([pull, other]);

    // NOTE: merged by hand already, so it is not closed
    await deliver(pullRequestEvent(pull, login));

    const { status, data: body } = await API.decideGate(
      openGateOf(waiting).id,
      { status: 'rejected' },
      headers,
    );

    const closes: unknown[] = [pull, other].map(({ repo, number }) =>
      GitHub.requestsTo('PATCH', repo.toLowerCase(), number).map(({ body: sent }) => sent),
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: expect.objectContaining({ status: 'rejected', decided_by: userId }),
    });

    expect(stateOf(await getTicket(waiting.id))).toEqual({
      status: 'cancelled',
      station: 'review',
      gate: null,
    });

    expect(closes).toEqual([[], [{ state: 'closed' }]]);
    expect(GitHub.getPullState(other.repo, other.number).state).toBe('closed');
  });

  it("should drop forge's own merge result when the hook finished the ticket first", async function () {
    const waiting: Ticket = await atCodeReview([pull]);
    const gate: OpenGate = openGateOf(waiting);
    const release: () => void = GitHub.holdMerges();

    const deciding: Promise<AxiosResponse> = API.decideGate(
      gate.id,
      { status: 'approved' },
      headers,
    );

    await vi.waitFor(() => expect(mergesOf(pull)).toHaveLength(1));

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
        body: expect.objectContaining({ status: 'approved', decided_by: userId }),
      },
    ]);

    expect(stateOf(finished)).toEqual({ status: 'done', station: 'deploy', gate: null });
    expect(await getTicket(waiting.id)).toEqual(finished);
  });

  it('should merge again, once, a ticket left waiting for its merge past RUN_MERGE_TIMEOUT', async function () {
    const created: Ticket = await createTicket('R0');
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull, other]));
    const reviewRun: StationRecord = built.stations[built.stations.length - 1];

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
      gate: null,
    });

    expect([mergesOf(pull), mergesOf(other)]).toEqual([
      [{ merge_method: 'squash', commit_title: GitHub.getPullState(pull.repo, pull.number).title }],
      [
        {
          merge_method: 'squash',
          commit_title: GitHub.getPullState(other.repo, other.number).title,
        },
      ],
    ]);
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

  it('should open code_review instead of merging when an R0 review reports R1', async function () {
    const created: Ticket = await createTicket('R0');
    const built: Ticket = await succeed(created, 'code', codeResultOf([pull]));
    const result: Record<string, unknown> = {
      ...reviewResultOf([pull]),
      risk: { level: 'R1', reason: 'changes a public API' },
    };

    const reviewed: Ticket = await succeed(built, 'review', result);
    const runs: string[] = reviewed.stations.map(
      ({ name, status }: StationRecord) => `${name}:${status}`,
    );

    expect({ ...stateOf(reviewed), risk: reviewed.risk, runs }).toEqual({
      status: 'waiting',
      station: 'review',
      gate: { id: expect.any(String), kind: 'code_review', created: expect.any(String) },
      risk: { level: 'R1', reason: 'raised by the review agent: changes a public API' },
      runs: ['build:succeeded', 'review:succeeded'],
    });

    expect(GitHub.requestsTo('PUT', pull.repo.toLowerCase(), pull.number, '/merge')).toEqual([]);
  });
});
