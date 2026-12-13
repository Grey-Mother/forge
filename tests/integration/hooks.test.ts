import { OpenGate, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { atCodeReview, getTicket, inReview, newPullRequest } from '../utils/pipeline';
import { openGateOf, PullRequestRef, stateOf, succeed } from '../utils/pipeline';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { deliver, pullRequestEvent, sign } from '../utils/hooks';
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
  await DB.close();
  await GitHub.stop();
});

describe('POST /v1/hooks/github', function () {
  const unsigned = { description: 'The signature is missing or does not match' };

  let headers: Record<string, string>;
  let pull: PullRequestRef;
  let login: string;

  beforeEach(function () {
    GitHub.reset();

    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    pull = newPullRequest();
    login = `octocat-${uuid()}`;
  });

  describe('2xx', function () {
    it('should finish a ticket waiting at code_review at deploy and close its gate as github:<login>', async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const gate: OpenGate = openGateOf(waiting);

      const { status, data: body } = await deliver(pullRequestEvent(pull, login));

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
        gate: null,
      });
      expect((await API.getGateById(gate.id, headers)).data).toMatchObject({
        status: 'approved',
        decided_by: `github:${login}`,
        decided: expect.any(String),
        comment: null,
      });
      expect(GitHub.requests).toEqual([]);
    });

    it('should take a delivery without X-Request-Id and answer with X-GitHub-Delivery as the request id', async function () {
      const deliveryId: string = uuid();

      const { status, headers: answered } = await deliver(pullRequestEvent(pull, login), {
        'X-GitHub-Delivery': deliveryId,
      });

      expect({ status, requestId: answered[Headers.X_REQUEST_ID] }).toEqual({
        status: HttpStatusCodes.OK,
        requestId: deliveryId,
      });
    });

    it('should finish a ticket with a review run still open, and record the late review on the run only', async function () {
      const reviewing: Ticket = await inReview([pull]);

      await deliver(pullRequestEvent(pull, login));

      const done: Ticket = await getTicket(reviewing.id);
      const reviewRun: StationRecord = done.stations[1];
      const after: Ticket = await succeed(done, 'review');

      expect(after).toEqual({
        ...done,
        stations: [done.stations[0], { ...reviewRun, status: 'succeeded' }],
      });
      expect(GitHub.requests).toEqual([]);
      expect(stateOf(done)).toEqual({ status: 'done', station: 'deploy', gate: null });
    });

    it('should finish a two-repo run only once both of its pull requests merged', async function () {
      const other: PullRequestRef = newPullRequest('Grey-Mother/agent');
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
        gate: null,
      });
    });

    it('should finish a two-repo run when the deliveries of both pull requests come at once', async function () {
      const other: PullRequestRef = newPullRequest('Grey-Mother/agent');
      const waiting: Ticket = await atCodeReview([pull, other]);
      const gate: OpenGate = openGateOf(waiting);

      const responses: AxiosResponse[] = await Promise.all([
        deliver(pullRequestEvent(pull, login)),
        deliver(pullRequestEvent(other, login)),
      ]);

      expect(responses.map(({ status }) => status)).toEqual([
        HttpStatusCodes.OK,
        HttpStatusCodes.OK,
      ]);
      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
        gate: null,
      });
      expect((await API.getGateById(gate.id, headers)).data).toMatchObject({
        status: 'approved',
        decided_by: `github:${login}`,
      });
    });

    it('should apply a redelivery once', async function () {
      const other: PullRequestRef = newPullRequest('Grey-Mother/agent');
      const waiting: Ticket = await atCodeReview([pull, other]);
      const deliveryId: string = uuid();
      const body: string = pullRequestEvent(pull, login);

      await deliver(body, { 'X-GitHub-Delivery': deliveryId });

      const merged: PullRequestRow | undefined = await DB.getPullRequest(
        pull.repo.toLowerCase(),
        pull.number,
      );
      const { status } = await deliver(body, { 'X-GitHub-Delivery': deliveryId });

      expect(status).toBe(HttpStatusCodes.OK);
      expect(merged).toMatchObject({ merged_at: expect.any(Number) });
      // NOTE: a second apply would set merged_at and modified again
      expect(await DB.getPullRequest(pull.repo.toLowerCase(), pull.number)).toEqual(merged);
      expect(stateOf(await getTicket(waiting.id))).toMatchObject({ status: 'waiting' });
    });

    it('should take a 2 MB body', async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const event: Record<string, unknown> = JSON.parse(pullRequestEvent(pull, login));
      const body: string = JSON.stringify({ ...event, padding: 'x'.repeat(2 * 1024 * 1024) });

      const { status } = await deliver(body);

      expect(status).toBe(HttpStatusCodes.OK);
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
        name: 'a review of a merged pull request',
        event: 'pull_request_review',
        body: (sent: PullRequestRef, by: string) => pullRequestEvent(sent, by),
      },
    ])('should answer 200 to $name and change nothing', async function ({ event, body }) {
      const waiting: Ticket = await atCodeReview([pull]);

      const { status } = await deliver(body(pull, login), { 'X-GitHub-Event': event });

      expect(status).toBe(HttpStatusCodes.OK);
      expect(await getTicket(waiting.id)).toEqual(waiting);
      expect(await DB.getPullRequest(pull.repo.toLowerCase(), pull.number)).toMatchObject({
        merged_at: null,
      });
    });

    it('should answer 200 to a pull request no run opened', async function () {
      const { status, data: body } = await deliver(pullRequestEvent(pull, login));

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: 'OK' });
      expect(await DB.getPullRequest(pull.repo.toLowerCase(), pull.number)).toBeUndefined();
    });

    it('should answer 200 to a pull request of a done ticket and change nothing', async function () {
      const reviewing: Ticket = await inReview([pull]);

      await deliver(pullRequestEvent(pull, login));

      const done: Ticket = await getTicket(reviewing.id);
      const merged: PullRequestRow | undefined = await DB.getPullRequest(
        pull.repo.toLowerCase(),
        pull.number,
      );

      const { status } = await deliver(pullRequestEvent(pull, login));

      expect(status).toBe(HttpStatusCodes.OK);
      expect(await getTicket(reviewing.id)).toEqual(done);
      expect(await DB.getPullRequest(pull.repo.toLowerCase(), pull.number)).toEqual(merged);
    });

    it('should answer 200 to a pull request of a cancelled ticket and change nothing', async function () {
      const waiting: Ticket = await atCodeReview([pull]);

      await API.decideGate(openGateOf(waiting).id, { status: 'rejected' }, headers);

      const cancelled: Ticket = await getTicket(waiting.id);
      const { status } = await deliver(pullRequestEvent(pull, login));

      expect(status).toBe(HttpStatusCodes.OK);
      expect(await getTicket(waiting.id)).toEqual(cancelled);
      expect(await DB.getPullRequest(pull.repo.toLowerCase(), pull.number)).toMatchObject({
        merged_at: null,
      });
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
      const { status, data } = await deliver(body, { 'X-Hub-Signature-256': signature(body) });

      expect({ status, body: data }).toEqual({
        status: HttpStatusCodes.UNAUTHORIZED,
        body: unsigned,
      });
      expect(await getTicket(waiting.id)).toEqual(waiting);
    });

    it('should reject unsigned junk with 401 before validating it', async function () {
      const body: string = JSON.stringify({ pull_request: 'junk', repository: 42 });

      const { status, data } = await deliver(body, {
        'X-Hub-Signature-256': undefined,
        'X-GitHub-Delivery': undefined,
        'X-GitHub-Event': undefined,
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
        headers: { 'X-GitHub-Delivery': undefined },
        description: `["headers should have required property 'x-github-delivery'"]`,
      },
      {
        name: 'a body that does not fit the event',
        body: () => JSON.stringify({ pull_request: { number: 'one' } }),
        headers: {},
        description: '["body/pull_request.number should be integer"]',
      },
    ])('should reject a signed delivery with $name with 400', async function (row) {
      const { status, data: body } = await deliver(row.body(), row.headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: row.description },
      });
    });

    it('should reject a body over 5 MB with 413', async function () {
      const body: string = JSON.stringify({ padding: 'x'.repeat(5 * 1024 * 1024) });

      const { status, data } = await deliver(body);

      expect({ status, body: data }).toEqual({
        status: HttpStatusCodes.REQUEST_TOO_LONG,
        body: { description: 'The body is over 5 MB' },
      });
    });
  });

  describe('5xx', function () {
    it('should answer 503 and save nothing, the delivery included, when the ticket stays locked', async function () {
      const waiting: Ticket = await atCodeReview([pull]);
      const deliveryId: string = uuid();
      const body: string = pullRequestEvent(pull, login);
      const unlock: () => Promise<void> = await DB.lockTicket(waiting.id);

      const failed: AxiosResponse = await deliver(body, { 'X-GitHub-Delivery': deliveryId });

      await unlock();

      expect({ status: failed.status, body: failed.data }).toEqual({
        status: HttpStatusCodes.SERVICE_UNAVAILABLE,
        body: { description: 'Service Unavailable' },
      });
      expect(await getTicket(waiting.id)).toEqual(waiting);

      const { status } = await deliver(body, { 'X-GitHub-Delivery': deliveryId });

      expect(status).toBe(HttpStatusCodes.OK);
      expect(stateOf(await getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
        gate: null,
      });
    });
  });
});
