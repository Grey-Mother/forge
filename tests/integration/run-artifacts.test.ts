import { CreateTicketInput, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { buildArtifactInput, buildRunReport, buildTicketInput } from '../utils/builders';
import { codeResultOf, createTicket, getTicket, inReview } from '../utils/pipeline';
import { newPullRequest, PullRequestRef, reviewResultOf } from '../utils/pipeline';
import { atPlanApproval, openGateOf, shownPullRequestOf } from '../utils/pipeline';
import { Artifacts, Common, Headers } from '../../src/helpers/constants';
import { OpenGate } from '../../src/servers/tickets/tickets.types';
import { deliver, pullRequestEvent } from '../utils/hooks';
import { buildAgentArtifact } from '../utils/builders';
import HttpStatusCodes from 'http-status-codes';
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

describe('PATCH /v1/tickets/:id/runs/:run_id with result.artifacts', function () {
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let input: CreateArtifactInput;
  let run: StationRecord;
  let ticket: Ticket;

  // NOTE: a ticket of unset risk waits for plan approval once its plan run succeeds
  function waitingWith(artifacts: Artifact[]): Ticket {
    const waiting: Ticket = {
      ...ticket,
      status: 'waiting',
      stations: [{ ...run, status: 'succeeded' }],
      gate: { id: expect.any(String), kind: 'plan_approval', created: expect.any(String) },
      artifacts,
      modified: expect.any(String),
    };

    return waiting;
  }

  async function expectTicket(expected: Ticket): Promise<void> {
    const { status, data: body }: AxiosResponse<Ticket> = await API.getTicketById(
      ticket.id,
      headers,
    );

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
  }

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    input = buildArtifactInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.stations;
  });

  describe('2xx', function () {
    it('should save a new artifact as the agent, answer the run and show the artifact on the ticket', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith([saved]);

      await expectTicket(expected);
    });

    it('should drop U+0000 from the name of an artifact', async function () {
      const item: CreateArtifactInput = { ...input, name: `${input.name}\u0000` };
      const report: Record<string, unknown> = buildRunReport('succeeded', [item]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith([saved]);

      await expectTicket(expected);
    });

    it('should attach the artifact that has the url, unchanged, and save no other', async function () {
      const { data: existing }: AxiosResponse<Artifact> = await API.createArtifact(input, headers);
      const item: CreateArtifactInput = { type: 'link', name: 'Another name', url: input.url };
      const report: Record<string, unknown> = buildRunReport('succeeded', [item]);
      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith([existing]);

      await expectTicket(expected);

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([existing]);
    });

    it.each([
      { name: 'no result', report: { status: 'succeeded' } },
      {
        name: 'a result without artifacts',
        report: { status: 'succeeded', result: { title: 'Plan' } },
      },
      { name: 'a result that is not an object', report: { status: 'succeeded', result: 'Plan' } },
      {
        name: 'an empty list of artifacts',
        report: { status: 'succeeded', result: { artifacts: [] } },
      },
    ])(
      'should record a report with $name as before, and attach no artifacts',
      async function ({ report }) {
        const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: { ...run, status: 'succeeded' },
        });

        const expected: Ticket = waitingWith([]);

        await expectTicket(expected);
      },
    );

    it('should record a running report without result.artifacts as before', async function () {
      const report: Record<string, unknown> = buildRunReport('running');
      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'running' },
      });
    });

    it.each([{ status: 'failed' }, { status: 'incomplete' }] as const)(
      'should attach the artifact of a report with the status $status',
      async function ({ status: reported }) {
        const report: Record<string, unknown> = buildRunReport(reported, [input]);
        const retry: StationRecord = {
          id: expect.any(String),
          name: 'plan',
          status: 'requested',
          attempt: 2,
        };

        const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: { ...run, status: reported },
        });

        const saved: Artifact = buildAgentArtifact(input);

        await expectTicket({
          ...ticket,
          stations: [{ ...run, status: reported }, retry],
          artifacts: [saved],
          modified: expect.any(String),
        });
      },
    );

    it('should attach the new artifact and keep the one the ticket had', async function () {
      const { data: attached }: AxiosResponse<Artifact> = await API.createArtifact(input, headers);
      const other: CreateArtifactInput = buildArtifactInput();
      const report: Record<string, unknown> = buildRunReport('succeeded', [other, input]);
      const saved: Artifact = buildAgentArtifact(other);

      await API.attachArtifact(ticket.id, { id: attached.id }, headers);

      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith([attached, saved]);

      await expectTicket(expected);
    });

    it('should save one artifact and one link for a url that is in the report two times', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input, input]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith([saved]);

      await expectTicket(expected);

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([saved]);
    });

    it('should save nothing for a second report on a run that ended', async function () {
      const first: Record<string, unknown> = buildRunReport('succeeded');
      const second: Record<string, unknown> = buildRunReport('failed', [input]);

      await API.reportRun(ticket.id, run.id, first);

      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        second,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith([]);

      await expectTicket(expected);

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([]);
    });
  });

  describe('4xx', function () {
    it.each([
      { name: 'an empty list of artifacts', count: 0 },
      { name: 'one artifact', count: 1 },
    ])('should reject a running report with $name with 400', async function ({ count }) {
      const artifacts: CreateArtifactInput[] = [input].slice(0, count);
      const report: Record<string, unknown> = buildRunReport('running', artifacts);
      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: 'A running report cannot have result.artifacts' },
      });

      await expectTicket(ticket);

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([]);
    });

    it.each([
      {
        name: 'an unknown type',
        change: { type: 'archive' },
        description:
          '["body/result.artifacts[0].type should be equal to one of the allowed values [plan,design,data,link]"]',
      },
      {
        name: 'an empty name',
        change: { name: Common.EMPTY_STRING },
        description: '["body/result.artifacts[0].name should NOT be shorter than 1 characters"]',
      },
      {
        name: 'an ftp url',
        change: { url: 'ftp://docs.example.com/plan' },
        description:
          '["body/result.artifacts[0].url should match pattern \\"^(https|http|s3)://\\""]',
      },
      {
        name: 'an unknown field',
        change: { user_id: Artifacts.AGENT_USER_ID },
        description: `["body/result.artifacts[0] should NOT have additional properties 'user_id'"]`,
      },
    ])(
      'should reject an artifact with $name with 400 and keep the run open',
      async function ({ change, description }) {
        const item: { url: string } = { ...input, ...change };
        const report: object = { status: 'succeeded', result: { artifacts: [item] } };
        const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });

        await expectTicket(ticket);

        const found: Artifact[] = await API.listArtifactsByUrl(item.url, headers);

        expect(found).toEqual([]);
      },
    );

    it('should reject a valid artifact that comes with one that is not valid, and save neither', async function () {
      const other: CreateArtifactInput = buildArtifactInput();
      const invalid: object = { ...other, type: 'archive' };
      const report: object = { status: 'succeeded', result: { artifacts: [input, invalid] } };
      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description:
            '["body/result.artifacts[1].type should be equal to one of the allowed values [plan,design,data,link]"]',
        },
      });

      await expectTicket(ticket);

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);
      const foundOther: Artifact[] = await API.listArtifactsByUrl(other.url, headers);

      expect(found).toEqual([]);
      expect(foundOther).toEqual([]);
    });

    it('should reject an artifact without a url with 400 and keep the run open', async function () {
      const { type, name }: CreateArtifactInput = input;
      const report: object = { status: 'succeeded', result: { artifacts: [{ type, name }] } };
      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["body/result.artifacts[0] should have required property 'url'"]` },
      });

      await expectTicket(ticket);
    });

    it('should reject more artifacts than the limit of a report with 400 and save none', async function () {
      const count: number = Artifacts.MAX_PER_TICKET + 1;
      const artifacts: CreateArtifactInput[] = Array.from({ length: count }, buildArtifactInput);
      const report: Record<string, unknown> = buildRunReport('succeeded', artifacts);
      const [{ url }]: CreateArtifactInput[] = artifacts;
      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["body/result.artifacts should NOT have more than ${Artifacts.MAX_PER_TICKET} items"]`,
        },
      });

      await expectTicket(ticket);

      const found: Artifact[] = await API.listArtifactsByUrl(url, headers);

      expect(found).toEqual([]);
    });
  });

  describe('for a ticket at its limit of artifacts', function () {
    const LIMIT: number = Artifacts.MAX_PER_TICKET;
    let attached: Artifact[];

    beforeEach(async function () {
      attached = await API.createArtifacts(LIMIT, headers);

      await API.attachArtifacts(ticket.id, attached, headers);
    });

    it('should reject a new artifact with 409, save nothing and keep the run open', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input]);
      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Ticket '${ticket.id}' has ${LIMIT} artifacts` },
      });

      await expectTicket({ ...ticket, artifacts: attached });

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([]);
    });

    it('should save neither of two new artifacts when the second passes the limit', async function () {
      const other: CreateArtifactInput = buildArtifactInput();
      const report: Record<string, unknown> = buildRunReport('succeeded', [input, other]);
      const [{ id: removed }, ...remaining]: Artifact[] = attached;

      await API.detachArtifact(ticket.id, removed, headers);

      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Ticket '${ticket.id}' has ${LIMIT} artifacts` },
      });

      await expectTicket({ ...ticket, artifacts: remaining });

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);
      const foundOther: Artifact[] = await API.listArtifactsByUrl(other.url, headers);

      expect(found).toEqual([]);
      expect(foundOther).toEqual([]);
    });

    it('should accept an artifact the ticket has with 200', async function () {
      const [{ type, name, url }]: Artifact[] = attached;
      const report: Record<string, unknown> = buildRunReport('succeeded', [{ type, name, url }]);
      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith(attached);

      await expectTicket(expected);
    });

    it('should accept the rejected report again once an artifact is removed from the ticket', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input]);
      const saved: Artifact = buildAgentArtifact(input);
      const [{ id: removed }, ...remaining]: Artifact[] = attached;

      await API.reportRun(ticket.id, run.id, report);
      await API.detachArtifact(ticket.id, removed, headers);

      const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded' },
      });

      const expected: Ticket = waitingWith([...remaining, saved]);

      await expectTicket(expected);
    });
  });
});

describe('When a run reports artifacts as the pipeline moves its ticket', function () {
  let headers: Record<string, string>;
  let input: CreateArtifactInput;
  let pull: PullRequestRef;
  let saved: Artifact;

  // NOTE: a succeeded code run's report that opened the pull request and made the artifact
  function codeReportOf(opened: PullRequestRef, made: CreateArtifactInput): object {
    const result: Record<string, unknown> = { ...codeResultOf([opened]), artifacts: [made] };
    const report: object = { status: 'succeeded', result };

    return report;
  }

  async function expectTicket(id: string, expected: Ticket): Promise<void> {
    const { status, data: body }: AxiosResponse<Ticket> = await API.getTicketById(id, headers);

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
  }

  beforeEach(function () {
    githubFake.reset();

    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    input = buildArtifactInput();
    saved = buildAgentArtifact(input);
    pull = newPullRequest();
  });

  it('should save the artifacts and the pull requests of a code run, and move the ticket on', async function () {
    const created: Ticket = await createTicket('R0');
    const [run]: StationRecord[] = created.stations;
    const report: object = codeReportOf(pull, input);
    const review: StationRecord = {
      id: expect.any(String),
      name: 'review',
      status: 'requested',
      attempt: 1,
    };

    const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
      created.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'succeeded' },
    });

    await expectTicket(created.id, {
      ...created,
      station: 'review',
      stations: [{ ...run, status: 'succeeded' }, review],
      pull_requests: [shownPullRequestOf(pull)],
      artifacts: [saved],
      modified: expect.any(String),
    });
  });

  it('should keep result.artifacts in the output document the next run reads', async function () {
    const created: Ticket = await createTicket('R0');
    const [run]: StationRecord[] = created.stations;
    const report: object = codeReportOf(pull, input);

    await API.reportRun(created.id, run.id, report);

    const { stations }: Ticket = await getTicket(created.id);
    const [, review]: StationRecord[] = stations;
    const { status, data: body }: AxiosResponse<unknown> = await API.getRunInput(
      created.id,
      review.id,
    );

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: report });
  });

  it('should save no artifact and no link for a report on a cancelled ticket', async function () {
    const waiting: Ticket = await atPlanApproval();
    const gate: OpenGate = openGateOf(waiting);
    const [run]: StationRecord[] = waiting.stations;
    const report: Record<string, unknown> = buildRunReport('failed', [input]);

    await API.decideGate(gate.id, { status: 'rejected' }, headers);

    const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
      waiting.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: run });

    await expectTicket(waiting.id, {
      ...waiting,
      status: 'cancelled',
      gate: null,
      modified: expect.any(String),
    });

    const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

    expect(found).toEqual([]);
  });

  it('should save the artifacts of a run that ends after its ticket is done, and keep the ticket done', async function () {
    const reviewing: Ticket = await inReview([pull]);
    const event: string = pullRequestEvent(pull, 'octocat');

    await deliver(event);

    const done: Ticket = await getTicket(reviewing.id);
    const run: StationRecord = done.stations[done.stations.length - 1];
    const reviews: Record<string, unknown> = reviewResultOf([pull]);
    const report: object = { status: 'succeeded', result: { ...reviews, artifacts: [input] } };
    const { status, data: body }: AxiosResponse<StationRecord> = await API.reportRun(
      done.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'succeeded' },
    });

    await expectTicket(done.id, {
      ...done,
      status: 'done',
      stations: [...done.stations.slice(0, -1), { ...run, status: 'succeeded' }],
      artifacts: [saved],
    });
  });
});

describe('When a run route is called without a request id', function () {
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let run: StationRecord;
  let ticket: Ticket;

  type Call = (sent: Record<string, string>) => Promise<AxiosResponse<unknown>>;

  const cases: { endpoint: string; call: Call }[] = [
    {
      endpoint: 'GET /v1/tickets/:id/runs/:run_id/input',
      call: (sent: Record<string, string>) => API.getRunInput(ticket.id, run.id, sent),
    },
    {
      endpoint: 'PATCH /v1/tickets/:id/runs/:run_id',
      call: (sent: Record<string, string>) =>
        API.reportRun(ticket.id, run.id, { status: 'running' }, sent),
    },
  ];

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.stations;
  });

  it.each(cases)(
    'should reject $endpoint without X-Request-Id with 400',
    async function ({ call }) {
      const sent: Record<string, string> = {};
      const { status, data: body }: AxiosResponse<unknown> = await call(sent);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    },
  );

  it.each(cases)(
    'should reject $endpoint with an empty X-Request-Id with 400',
    async function ({ call }) {
      const sent: Record<string, string> = { [Headers.X_REQUEST_ID]: Common.EMPTY_STRING };
      const { status, data: body }: AxiosResponse<unknown> = await call(sent);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers/${Headers.X_REQUEST_ID} should NOT be shorter than 1 characters"]`,
        },
      });
    },
  );

  it('should leave the run open after the rejected calls, and answer both with the header', async function () {
    const sent: Record<string, string> = { [Headers.X_REQUEST_ID]: uuid() };
    const report: Record<string, unknown> = buildRunReport('running');

    await API.reportRun(ticket.id, run.id, report, {});

    const input: AxiosResponse<unknown> = await API.getRunInput(ticket.id, run.id, sent);
    const reported: AxiosResponse<StationRecord> = await API.reportRun(
      ticket.id,
      run.id,
      report,
      sent,
    );

    expect({ status: input.status, body: input.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { task: expect.any(String) },
    });

    expect({ status: reported.status, body: reported.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'running' },
    });
  });
});
