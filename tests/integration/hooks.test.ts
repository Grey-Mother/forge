import {
  shownPullRequestOf,
  PullRequestRef,
  newPullRequest,
  reviewResultOf,
  decidedGateOf,
  atCodeReview,
  codeResultOf,
  openGateOf,
  getTicket,
  inReview,
  stateOf,
  succeed,
  fail,
} from '../utils/pipeline';
import { OpenGate, RunSummary, Ticket } from '../../src/servers/tickets/tickets.types';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { deliver, pullRequestEvent, sign } from '../utils/hooks';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import { randomUUID as uuid } from 'crypto';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import DB from '../utils/db';

// NOTE: pull request rows are read from the database where the ticket does not show enough

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('POST /v1/hooks/github', function () {
  const unsigned: Record<string, string> = {
    description: 'The signature is missing or does not match',
  };

  let headers: Record<string, string>;
  let pull: PullRequestRef;
  let other: PullRequestRef;
  let login: string;
  let deliveryId: string;

  beforeEach(function () {
    githubFake.reset();

    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    pull = newPullRequest();
    other = newPullRequest('Grey-Mother/agent');
    login = `octocat-${uuid()}`;
    deliveryId = uuid();
  });

  describe('2xx', function () {
    it('should finish a ticket waiting at code_review at deploy and close its gate as github:<login>', async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const gate: OpenGate = openGateOf(waiting);

      const { status, data: body }: AxiosResponse<unknown> = await deliver(
        pullRequestEvent(pull, login),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
      });

      const closed: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

      expect({ status: closed.status, body: closed.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...gate,
          ticket_id: waiting.id,
          status: 'approved',
          decided_by: `github:${login}`,
          decided: expect.any(String),
          modified: expect.any(String),
        },
      });

      expect(githubFake.mergesOf(pull)).toEqual([]);
    });

    it.each([
      { name: 'null', omit: false },
      { name: 'left out', omit: true },
    ])(
      'should close the code_review gate as github when merged_by is $name',
      async function ({ omit }) {
        const waiting: Ticket = await atCodeReview([pull]);
        const gate: OpenGate = openGateOf(waiting);
        const event: Record<string, Record<string, unknown>> = JSON.parse(
          pullRequestEvent(pull, null),
        );

        if (omit) delete event.pull_request.merged_by;

        const sent: string = JSON.stringify(event);
        const { status, data: body }: AxiosResponse<unknown> = await deliver(sent);

        expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
        expect(stateOf(await getTicket(waiting.id))).toMatchObject({ status: 'done' });
        const read: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

        expect({ status: read.status, body: read.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: decidedGateOf(waiting, gate, 'approved', 'github'),
        });
      },
    );

    it('should take a delivery without X-Request-Id and answer with X-GitHub-Delivery as the request id', async function () {
      const sent: AxiosResponse<unknown> = await deliver(pullRequestEvent(pull, login), {
        [Headers.X_GITHUB_DELIVERY]: deliveryId,
      });

      expect({
        status: sent.status,
        body: sent.data,
        requestId: sent.headers[Headers.X_REQUEST_ID],
      }).toEqual({ status: HttpStatusCodes.OK, body: 'OK', requestId: deliveryId });
    });

    it('should finish a ticket with a review run still open, and record the late review on the run only', async function () {
      const reviewing: Ticket = await inReview([pull]);

      // NOTE: only the checks were read so far; the hook itself asks GitHub nothing
      githubFake.reset();
      await deliver(pullRequestEvent(pull, login));

      const done: Ticket = await getTicket(reviewing.id);
      const [plan, build, reviewRun]: RunSummary[] = done.runs;
      const after: Ticket = await succeed(done, 'review', reviewResultOf([pull]));

      expect(after).toEqual({
        ...done,
        runs: [plan, build, { ...reviewRun, status: 'succeeded', finished: expect.any(String) }],
      });

      expect(githubFake.mergesOf(pull)).toEqual([]);
      expect(stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
    });

    it('should finish a ticket whose code_review asked for changes, and keep that decision', async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const gate: OpenGate = openGateOf(waiting);

      await API.decideGate(gate.id, { status: 'changes_requested' }, headers);

      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'in_progress',
        station: 'build',
      });

      await deliver(pullRequestEvent(pull, login));

      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
      });

      const read: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

      expect({ status: read.status, body: read.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: decidedGateOf(waiting, gate, 'changes_requested', headers[Headers.X_USER_ID]),
      });
    });

    it("should keep a done ticket's pull requests when its fix run reports after the merge", async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const gate: OpenGate = openGateOf(waiting);

      await API.decideGate(gate.id, { status: 'changes_requested' }, headers);
      await deliver(pullRequestEvent(pull, login));

      const done: Ticket = await getTicket(waiting.id);
      const result: Record<string, unknown> = codeResultOf([pull]);
      const after: Ticket = await succeed(done, 'code', result);

      expect(stateOf(after)).toEqual({ status: 'done', station: 'deploy' });
      expect(after.runs.at(-1)).toMatchObject({ station: 'build', status: 'succeeded' });
      expect(after.pull_requests).toEqual([
        shownPullRequestOf(pull, { merged: expect.any(String) }),
      ]);
    });

    it('should finish an R0 ticket left waiting after its review failed twice', async function () {
      const reviewing: Ticket = await inReview([pull]);
      const retried: Ticket = await fail(reviewing, 'review');
      const waiting: Ticket = await fail(retried, 'review');

      await deliver(pullRequestEvent(pull, login));

      expect(stateOf(waiting)).toEqual({ status: 'waiting', station: 'review' });
      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
      });
    });

    it('should finish a ticket a person stopped at review', async function () {
      const reviewing: Ticket = await inReview([pull]);

      const { data: stopped }: AxiosResponse<Ticket> = await API.updateTicket(
        reviewing.id,
        { status: 'waiting' },
        headers,
      );

      const { status, data: body }: AxiosResponse<unknown> = await deliver(
        pullRequestEvent(pull, login),
      );

      const merged: Ticket = await getTicket(reviewing.id);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(stateOf(stopped)).toEqual({ status: 'waiting', station: 'review' });
      expect(stateOf(merged)).toEqual({ status: 'done', station: 'deploy' });
    });

    it('should finish a two-repo run only once both of its pull requests merged', async function () {
      const waiting: Ticket = await atCodeReview([pull, other]);
      const gate: OpenGate = openGateOf(waiting);

      await deliver(pullRequestEvent(pull, login));

      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'waiting',
        station: 'review',
        gate,
      });

      await deliver(pullRequestEvent(other, login));

      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
      });
    });

    it('should finish a two-repo run when the deliveries of both pull requests come at once', async function () {
      const waiting: Ticket = await atCodeReview([pull, other]);
      const gate: OpenGate = openGateOf(waiting);

      const responses: AxiosResponse<unknown>[] = await Promise.all([
        deliver(pullRequestEvent(pull, login)),
        deliver(pullRequestEvent(other, login)),
      ]);

      expect(responses.map(({ status, data: body }) => ({ status, body }))).toEqual([
        { status: HttpStatusCodes.OK, body: 'OK' },
        { status: HttpStatusCodes.OK, body: 'OK' },
      ]);

      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
      });

      const read: AxiosResponse<unknown> = await API.getGateById(gate.id, headers);

      expect({ status: read.status, body: read.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: decidedGateOf(waiting, gate, 'approved', `github:${login}`),
      });
    });

    it('should apply a redelivery once', async function () {
      const waiting: Ticket = await atCodeReview([pull, other]);
      const body: string = pullRequestEvent(pull, login);

      await deliver(body, { [Headers.X_GITHUB_DELIVERY]: deliveryId });

      const merged: PullRequestRow | undefined = await DB.getPullRequest(pull);
      const again: AxiosResponse<unknown> = await deliver(body, {
        [Headers.X_GITHUB_DELIVERY]: deliveryId,
      });

      expect({ status: again.status, body: again.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: 'OK',
      });

      expect(merged).toMatchObject({ merged: expect.any(Number) });
      // NOTE: a second apply would set merged and modified again
      expect(await DB.getPullRequest(pull)).toEqual(merged);
      expect(stateOf(await getTicket(waiting.id))).toMatchObject({ status: 'waiting' });
    });

    it.each([
      { name: '2 MB', size: 2 * 1024 * 1024 },
      { name: '8 MB', size: 8 * 1024 * 1024 },
    ])('should take a $name body', async function ({ size }) {
      const waiting: Ticket = await atCodeReview([pull]);
      const event: Record<string, unknown> = JSON.parse(pullRequestEvent(pull, login));
      const unpadded: number = JSON.stringify({ ...event, padding: '' }).length;
      const body: string = JSON.stringify({ ...event, padding: 'x'.repeat(size - unpadded) });
      const { status, data }: AxiosResponse<unknown> = await deliver(body);

      expect({ size: Buffer.byteLength(body), status, body: data }).toEqual({
        size,
        status: HttpStatusCodes.OK,
        body: 'OK',
      });

      expect(stateOf(await getTicket(waiting.id))).toMatchObject({ status: 'done' });
    });

    it.each([
      {
        name: 'another event',
        event: 'ping',
        body: () => JSON.stringify({ zen: 'Keep it logically awesome.', hook_id: 1 }),
      },
      {
        name: 'a pull request closed without being merged',
        event: 'pull_request',
        body: (sent: PullRequestRef, by: string) =>
          pullRequestEvent(sent, by, { action: 'closed', merged: false }),
      },
      {
        name: 'a pull request opened',
        event: 'pull_request',
        body: (sent: PullRequestRef, by: string) =>
          pullRequestEvent(sent, by, { action: 'opened', merged: false }),
      },
      {
        name: 'a pull_request event forge cannot read, logged at warn',
        event: 'pull_request',
        body: (sent: PullRequestRef) =>
          JSON.stringify({
            action: 'closed',
            pull_request: { number: sent.number },
            repository: { full_name: sent.repository },
          }),
      },
      {
        name: 'a review of a merged pull request',
        event: 'pull_request_review',
        body: (sent: PullRequestRef, by: string) => pullRequestEvent(sent, by),
      },
    ])('should answer 200 to $name and change nothing', async function ({ event, body }) {
      const waiting: Ticket = await atCodeReview([pull]);

      const sent: AxiosResponse<unknown> = await deliver(body(pull, login), {
        [Headers.X_GITHUB_EVENT]: event,
      });

      expect({ status: sent.status, body: sent.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: 'OK',
      });

      expect(await getTicket(waiting.id)).toEqual(waiting);
      expect(await DB.getPullRequest(pull)).toMatchObject({ merged: null });
    });

    it('should answer 200 to a pull request no run opened', async function () {
      const { status, data: body }: AxiosResponse<unknown> = await deliver(
        pullRequestEvent(pull, login),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(await DB.getPullRequest(pull)).toBeUndefined();
    });

    it('should answer 200 to a pull request of a done ticket and change nothing', async function () {
      const reviewing: Ticket = await inReview([pull]);

      await deliver(pullRequestEvent(pull, login));

      const done: Ticket = await getTicket(reviewing.id);
      const merged: PullRequestRow | undefined = await DB.getPullRequest(pull);
      const { status, data: body }: AxiosResponse<unknown> = await deliver(
        pullRequestEvent(pull, login),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(await getTicket(reviewing.id)).toEqual(done);
      expect(await DB.getPullRequest(pull)).toEqual(merged);
    });

    it('should answer 200 to a pull request of a cancelled ticket and change nothing', async function () {
      const waiting: Ticket = await atCodeReview([pull]);

      await API.decideGate(openGateOf(waiting).id, { status: 'rejected' }, headers);

      const cancelled: Ticket = await getTicket(waiting.id);
      const { status, data: body }: AxiosResponse<unknown> = await deliver(
        pullRequestEvent(pull, login),
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(await getTicket(waiting.id)).toEqual(cancelled);
      expect(await DB.getPullRequest(pull)).toMatchObject({ merged: null });
    });
  });

  describe('4xx', function () {
    it.each([
      { name: 'a missing signature', signature: () => undefined },
      { name: 'a signature with another secret', signature: (body: string) => sign(body, 'x') },
      { name: 'a malformed signature of the wrong length', signature: () => 'sha256=abc' },
      { name: 'a signature of another body', signature: () => sign('{}') },
    ])('should reject $name with 401 and change nothing', async function ({ signature }) {
      const waiting: Ticket = await atCodeReview([pull]);
      const body: string = pullRequestEvent(pull, login);

      const { status, data }: AxiosResponse<unknown> = await deliver(body, {
        [Headers.X_HUB_SIGNATURE_256]: signature(body),
      });

      expect({ status, body: data }).toEqual({
        status: HttpStatusCodes.UNAUTHORIZED,
        body: unsigned,
      });

      expect(await getTicket(waiting.id)).toEqual(waiting);
    });

    it('should reject unsigned junk with 401 before validating it', async function () {
      const body: string = JSON.stringify({ pull_request: 'junk', repository: 42 });

      const { status, data }: AxiosResponse<unknown> = await deliver(body, {
        [Headers.X_HUB_SIGNATURE_256]: undefined,
        [Headers.X_GITHUB_DELIVERY]: undefined,
        [Headers.X_GITHUB_EVENT]: undefined,
      });

      expect({ status, body: data }).toEqual({
        status: HttpStatusCodes.UNAUTHORIZED,
        body: unsigned,
      });
    });

    it.each([
      {
        name: 'a missing X-GitHub-Delivery',
        body: () => '{}',
        headers: { [Headers.X_GITHUB_DELIVERY]: undefined },
        description: `["headers should have required property 'x-github-delivery'"]`,
      },
      {
        name: 'a body that does not fit the event',
        body: () => JSON.stringify({ pull_request: { number: 'one' } }),
        headers: {},
        description: '["body/pull_request.number should be integer"]',
      },
    ])('should reject a signed delivery with $name with 400', async function (row) {
      const { status, data: body }: AxiosResponse<unknown> = await deliver(row.body(), row.headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: row.description },
      });
    });

    it('should reject a form-encoded delivery with 415 and change nothing', async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const body: string = `payload=${encodeURIComponent(pullRequestEvent(pull, login))}`;

      const { status, data }: AxiosResponse<unknown> = await deliver(body, {
        [Headers.CONTENT_TYPE]: 'application/x-www-form-urlencoded',
      });

      expect({ status, body: data }).toEqual({
        status: HttpStatusCodes.UNSUPPORTED_MEDIA_TYPE,
        body: { description: 'The body must be application/json' },
      });

      expect(await getTicket(waiting.id)).toEqual(waiting);
    });

    it('should reject a body over 10 MB with 413', async function () {
      const body: string = JSON.stringify({ padding: 'x'.repeat(11_000_000) });

      const { status, data }: AxiosResponse<unknown> = await deliver(body);

      expect({ status, body: data }).toEqual({
        status: HttpStatusCodes.REQUEST_TOO_LONG,
        body: { description: 'request entity too large' },
      });
    });
  });

  describe('5xx', function () {
    it('should answer 503 and save nothing, the delivery included, when the ticket stays locked', async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const body: string = pullRequestEvent(pull, login);
      // NOTE: the lock is taken in the database directly: no API holds a ticket's lock
      const unlock: () => Promise<void> = await DB.lockTicket(waiting.id);

      const failed: AxiosResponse<unknown> = await deliver(body, {
        [Headers.X_GITHUB_DELIVERY]: deliveryId,
      });

      await unlock();

      expect({ status: failed.status, body: failed.data }).toEqual({
        status: HttpStatusCodes.SERVICE_UNAVAILABLE,
        body: { description: 'Service Unavailable' },
      });

      expect(await getTicket(waiting.id)).toEqual(waiting);

      const retried: AxiosResponse<unknown> = await deliver(body, {
        [Headers.X_GITHUB_DELIVERY]: deliveryId,
      });

      expect({ status: retried.status, body: retried.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: 'OK',
      });

      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
      });
    });
  });
});
