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
  atUiCheck,
  atBuild,
  stateOf,
  succeed,
  headers,
  atGate,
  keyOf,
} from '../utils/pipeline';
import { RunSummary, GateKind, OpenGate, Ticket } from '../../src/servers/tickets/tickets.types';
import githubFake, { FakePullRequest, checkRun } from '../utils/github';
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
    const gate: OpenGate = openGateOf(reviewed);

    expect(stateOf(reviewed)).toEqual({ status: 'waiting', station: 'review', gate });
    expect(gate.kind).toBe('code_review');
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
      body: decidedGateOf(read, gate, 'approved', userId, [keyOf(pull)]),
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

  it('should cancel a ticket whose ui_check is rejected and close its pull request', async function () {
    const waiting: Ticket = await atUiCheck([pull]);

    await API.decideGate(openGateOf(waiting).id, { status: 'rejected' }, headers);

    expect(stateOf(await getTicket(waiting.id))).toEqual({ status: 'cancelled', station: 'build' });
    expect(githubFake.getPullState(pull.repository, pull.number).state).toBe('closed');
    expect(githubFake.mergesOf(pull)).toEqual([]);
  });

  it('should finish a ticket that waits at ui_check when a person merges it on GitHub', async function () {
    const waiting: Ticket = await atUiCheck([pull]);

    await deliver(pullRequestEvent(pull, login));

    const done: Ticket = await getTicket(waiting.id);

    expect(stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
    expect(done.gates).toEqual([
      expect.objectContaining({
        id: openGateOf(waiting).id,
        kind: 'ui_check',
        status: 'approved',
        decided_by: `github:${login}`,
      }),
    ]);
    expect(githubFake.mergesOf(pull)).toEqual([]);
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
        body: decidedGateOf(waiting, gate, 'approved', userId, [keyOf(pull)]),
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

describe('Merging only the chosen pull requests of a code_review', function () {
  const failMerge: FakePullRequest['failMerge'] = {
    status: HttpStatusCodes.METHOD_NOT_ALLOWED,
    message: 'Required status check',
  };

  let pull: PullRequestRef;
  let other: PullRequestRef;
  let waiting: Ticket;
  let gate: OpenGate;
  let userId: string;
  let sent: Record<string, string>;

  // NOTE: a person approves only these at the gate
  async function approve(
    gateId: string,
    ...pulls: PullRequestRef[]
  ): Promise<AxiosResponse<unknown>> {
    const response: AxiosResponse<unknown> = await API.decideGate(
      gateId,
      { status: 'approved', pull_requests: pulls },
      sent,
    );

    return response;
  }

  function isOk({ status }: AxiosResponse<unknown>): boolean {
    const ok: boolean = status === HttpStatusCodes.OK;

    return ok;
  }

  // NOTE: the ticket at a new code_review gate, and what is left to decide there
  function expectWaitingAgain(ticket: Ticket): void {
    const next: OpenGate = openGateOf(ticket);

    expect(stateOf(ticket)).toEqual({ status: 'waiting', station: 'review', gate: next });
    expect(next.kind).toBe('code_review');
    expect(next.id).not.toBe(gate.id);
  }

  beforeEach(async function () {
    githubFake.reset();

    userId = uuid();
    sent = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    pull = newPullRequest();
    other = newPullRequest('Grey-Mother/agent');
    waiting = await atCodeReview([pull, other]);
    gate = openGateOf(waiting);
  });

  it('should merge the chosen one and wait at a new gate, then finish once the rest is approved', async function () {
    const { status, data: body }: AxiosResponse<unknown> = await approve(gate.id, pull);

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: decidedGateOf(waiting, gate, 'approved', userId, [keyOf(pull)]),
    });

    const partial: Ticket = await getTicket(waiting.id);

    expectWaitingAgain(partial);
    expect(partial.gates[0]).toEqual(body);
    expect(partial.pull_requests).toEqual([
      shownPullRequestOf(other),
      shownPullRequestOf(pull, { merged: expect.any(String) }),
    ]);
    expect(githubFake.mergesOf(other)).toEqual([]);

    await approve(openGateOf(partial).id, other);

    const done: Ticket = await getTicket(waiting.id);

    expect(stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
    expect(done.gates.map(({ pull_requests }) => pull_requests)).toEqual([
      [keyOf(pull)],
      [keyOf(other)],
    ]);
    expect(githubFake.mergesOf(pull)).toHaveLength(1);
    expect(githubFake.mergesOf(other)).toHaveLength(1);
  });

  it('should merge them all when the approval names none, and list them on the gate', async function () {
    const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
      gate.id,
      { status: 'approved' },
      sent,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: decidedGateOf(waiting, gate, 'approved', userId, [keyOf(other), keyOf(pull)]),
    });
    expect(stateOf(await getTicket(waiting.id))).toEqual({ status: 'done', station: 'deploy' });
  });

  it.each<{ name: string; conclusion: string | null }>([
    { name: 'failed', conclusion: 'FAILURE' },
    { name: 'are pending', conclusion: null },
  ])(
    'should merge the chosen one while the checks of the other $name',
    async function ({ conclusion }) {
      githubFake.setPull(other.repository, other.number, {
        checks: { contexts: [checkRun('lint', conclusion)] },
      });

      await approve(gate.id, pull);

      const { pull_requests }: Ticket = await getTicket(waiting.id);

      expect(pull_requests.find(({ number }) => number === pull.number)).toEqual(
        shownPullRequestOf(pull, { merged: expect.any(String) }),
      );
      expect(githubFake.mergesOf(other)).toEqual([]);
    },
  );

  it('should keep why GitHub refused the chosen one, and leave the other alone', async function () {
    githubFake.setPull(pull.repository, pull.number, { failMerge });

    await approve(gate.id, pull);

    const refused: Ticket = await getTicket(waiting.id);

    expectWaitingAgain(refused);
    expect(refused.pull_requests).toEqual([
      shownPullRequestOf(other),
      shownPullRequestOf(pull, { merge_error: 'Required status check' }),
    ]);
    expect(githubFake.mergesOf(other)).toEqual([]);
  });

  it('should merge only the chosen one, once, after a crash before the merge', async function () {
    const mergeTimeout: number = Number(process.env.RUN_MERGE_TIMEOUT);

    // NOTE: through the database: no API leaves a ticket merge-pending, as a crash before merging
    await DB.approveGate(waiting.id, [keyOf(pull)]);
    await DB.backdateTicket(waiting.id, mergeTimeout + 1_000);

    await vi.waitFor(async () => expectWaitingAgain(await getTicket(waiting.id)), {
      timeout: 10_000,
      interval: 250,
    });

    expect(githubFake.mergesOf(pull)).toHaveLength(1);
    expect(githubFake.mergesOf(other)).toEqual([]);
  });

  it('should take one of two choices sent at the same time, and merge only that one', async function () {
    const [first, second]: AxiosResponse<unknown>[] = await Promise.all([
      approve(gate.id, pull),
      approve(gate.id, other),
    ]);

    const isFirst: boolean = isOk(first);
    const [won, lost]: AxiosResponse<unknown>[] = isFirst ? [first, second] : [second, first];
    const [merged, left]: PullRequestRef[] = isFirst ? [pull, other] : [other, pull];

    expect([won, lost].map(({ status, data: body }) => ({ status, body }))).toEqual([
      {
        status: HttpStatusCodes.OK,
        body: decidedGateOf(waiting, gate, 'approved', userId, [keyOf(merged)]),
      },
      {
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Gate '${gate.id}' was already decided` },
      },
    ]);
    expect(githubFake.mergesOf(merged)).toHaveLength(1);
    expect(githubFake.mergesOf(left)).toEqual([]);
  });

  it('should keep the merged one through a fix run for the rest', async function () {
    await approve(gate.id, pull);

    const partial: Ticket = await getTicket(waiting.id);

    await API.decideGate(openGateOf(partial).id, { status: 'changes_requested' }, sent);

    const fixing: Ticket = await getTicket(waiting.id);

    expect(stateOf(fixing)).toEqual({ status: 'in_progress', station: 'build' });

    const built: Ticket = await succeed(fixing, 'code', codeResultOf([other]));
    const reviewed: Ticket = await succeed(built, 'review', reviewResultOf([other]));

    expect(reviewed.pull_requests).toEqual([
      shownPullRequestOf(other),
      shownPullRequestOf(pull, { merged: expect.any(String) }),
    ]);

    await API.decideGate(openGateOf(reviewed).id, { status: 'approved' }, sent);

    expect(stateOf(await getTicket(waiting.id))).toEqual({ status: 'done', station: 'deploy' });
    expect(githubFake.mergesOf(pull)).toHaveLength(1);
    expect(githubFake.mergesOf(other)).toHaveLength(1);
  });

  it('should finish when a person merges the rest on GitHub, and change nothing on a redelivery', async function () {
    const login: string = `octocat-${uuid()}`;
    const delivery: Record<string, string> = { [Headers.X_GITHUB_DELIVERY]: uuid() };
    const event: string = pullRequestEvent(other, login);

    await approve(gate.id, pull);
    await deliver(event, delivery);

    const done: Ticket = await getTicket(waiting.id);

    expect(stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
    expect(done.gates.map(({ pull_requests }) => pull_requests)).toEqual([
      [keyOf(pull)],
      undefined,
    ]);

    await deliver(event, delivery);

    expect(await getTicket(waiting.id)).toEqual(done);
  });

  it.each<{ name: string; toBody: () => object; toDescription: () => string }>([
    {
      name: 'one that is not of the ticket next to one that is',
      toBody: () => ({ status: 'approved', pull_requests: [pull, { ...pull, number: 1 }] }),
      toDescription: () => 'Grey-Mother/forge#1 is not a pull request of this ticket',
    },
    {
      name: 'an empty list',
      toBody: () => ({ status: 'approved', pull_requests: [] }),
      toDescription: () =>
        'Choose at least one pull request, or leave pull_requests out to approve all of them',
    },
    {
      name: 'a choice with a rejection',
      toBody: () => ({ status: 'rejected', pull_requests: [pull] }),
      toDescription: () => 'Pull requests can only be chosen with an approval',
    },
    {
      name: 'a choice with a request for changes',
      toBody: () => ({ status: 'changes_requested', pull_requests: [pull] }),
      toDescription: () => 'Pull requests can only be chosen with an approval',
    },
    {
      name: 'one without a number',
      toBody: () => ({
        status: 'approved',
        pull_requests: [{ repository: 'Grey-Mother/forge' }],
      }),
      toDescription: () => `["body/pull_requests[0] should have required property 'number'"]`,
    },
  ])('should refuse $name with 400 and merge nothing', async function ({ toBody, toDescription }) {
    const { status, data: body }: AxiosResponse<unknown> = await API.decideGate(
      gate.id,
      toBody(),
      sent,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.BAD_REQUEST,
      body: { description: toDescription() },
    });
    expect((await getTicket(waiting.id)).gate).toEqual(gate);
    expect([githubFake.mergesOf(pull), githubFake.mergesOf(other)]).toEqual([[], []]);
  });

  it('should refuse a pull request of another ticket with 400', async function () {
    const foreign: PullRequestRef = newPullRequest();

    await atCodeReview([foreign]);

    const { status, data: body }: AxiosResponse<unknown> = await approve(gate.id, foreign);

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.BAD_REQUEST,
      body: {
        description: `Grey-Mother/forge#${foreign.number} is not a pull request of this ticket`,
      },
    });
    expect((await getTicket(waiting.id)).gate).toEqual(gate);
    expect(githubFake.mergesOf(foreign)).toEqual([]);
  });

  it('should refuse one merged already with 400', async function () {
    await deliver(pullRequestEvent(pull, `octocat-${uuid()}`));

    const { status, data: body }: AxiosResponse<unknown> = await approve(gate.id, pull, other);

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.BAD_REQUEST,
      body: { description: `Grey-Mother/forge#${pull.number} is already merged` },
    });
    expect((await getTicket(waiting.id)).gate).toEqual(gate);
    expect(githubFake.mergesOf(other)).toEqual([]);
  });

  it.each<{ kind: GateKind }>([
    { kind: 'plan_approval' },
    { kind: 'ui_check' },
    { kind: 'budget' },
  ])('should refuse a choice at a $kind gate with 400', async function ({ kind }) {
    const elsewhere: Ticket = await atGate(kind);
    const open: OpenGate = openGateOf(elsewhere);
    const { status, data: body }: AxiosResponse<unknown> = await approve(open.id, pull);

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.BAD_REQUEST,
      body: {
        description: `Gate '${open.id}' is a ${kind} gate; pull requests can only be chosen at a code_review gate`,
      },
    });
    expect((await getTicket(elsewhere.id)).gate).toEqual(open);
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
