import { CreateTicketInput, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { buildArtifactInput, buildRunReport, buildTicketInput } from '../utils/builders';
import { codeResultOf, createTicket, getTicket, inReview } from '../utils/pipeline';
import { newPullRequest, PullRequestRef, reviewResultOf } from '../utils/pipeline';
import { Artifacts, Common, Headers } from '../../src/helpers/constants';
import { deliver, pullRequestEvent } from '../utils/hooks';
import { buildAgentArtifact } from '../utils/builders';
import { shownPullRequestOf } from '../utils/pipeline';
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

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    input = buildArtifactInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.stations;
  });

  describe('2xx', function () {
    it('should save a new artifact as the agent, return it and show it on the ticket', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded', artifacts: [saved] },
      });

      const expected: Ticket = waitingWith(body.artifacts);
      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });
    });

    it('should attach the artifact that has the url, unchanged, and save no other', async function () {
      const { data: existing }: AxiosResponse<Artifact> = await API.createArtifact(input, headers);
      const item: CreateArtifactInput = { type: 'link', name: 'Another name', url: input.url };
      const report: Record<string, unknown> = buildRunReport('succeeded', [item]);
      const expected: Ticket = waitingWith([existing]);
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded', artifacts: [existing] },
      });

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });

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
      'should record a report with $name as before, with no artifacts',
      async function ({ report }) {
        const expected: Ticket = waitingWith([]);
        const { status, data: body }: AxiosResponse<any> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: { ...run, status: 'succeeded', artifacts: [] },
        });

        const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
          ticket.id,
          headers,
        );

        expect({ status: getStatus, body: getBody }).toEqual({
          status: HttpStatusCodes.OK,
          body: expected,
        });
      },
    );

    it('should return no artifacts for a running report', async function () {
      const report: Record<string, unknown> = buildRunReport('running');
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'running', artifacts: [] },
      });
    });

    it.each([{ status: 'failed' }, { status: 'incomplete' }] as const)(
      'should attach the artifact of a report with the status $status',
      async function ({ status: reported }) {
        const report: Record<string, unknown> = buildRunReport(reported, [input]);
        const saved: Artifact = buildAgentArtifact(input);
        const retry: StationRecord = {
          id: expect.any(String),
          name: 'plan',
          status: 'requested',
          attempt: 2,
        };

        const { status, data: body }: AxiosResponse<any> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: { ...run, status: reported, artifacts: [saved] },
        });

        const expected: Ticket = {
          ...ticket,
          stations: [{ ...run, status: reported }, retry],
          artifacts: body.artifacts,
          modified: expect.any(String),
        };

        const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
          ticket.id,
          headers,
        );

        expect({ status: getStatus, body: getBody }).toEqual({
          status: HttpStatusCodes.OK,
          body: expected,
        });
      },
    );

    it('should return the artifacts in the order of the report, one the ticket had included', async function () {
      const { data: attached }: AxiosResponse<Artifact> = await API.createArtifact(input, headers);
      const other: CreateArtifactInput = buildArtifactInput();
      const report: Record<string, unknown> = buildRunReport('succeeded', [other, input]);
      const saved: Artifact = buildAgentArtifact(other);

      await API.attachArtifact(ticket.id, { id: attached.id }, headers);

      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded', artifacts: [saved, attached] },
      });

      const expected: Ticket = waitingWith([attached, body.artifacts[0]]);
      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });
    });

    it('should save one artifact and one link for a url that is in the report two times', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input, input]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded', artifacts: [saved, saved] },
      });

      const [first, second]: Artifact[] = body.artifacts;
      const expected: Ticket = waitingWith([first]);
      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect(second).toEqual(first);
      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([first]);
    });

    it('should save nothing for a second report on a run that ended', async function () {
      const first: Record<string, unknown> = buildRunReport('succeeded');
      const second: Record<string, unknown> = buildRunReport('failed', [input]);
      const expected: Ticket = waitingWith([]);

      await API.reportRun(ticket.id, run.id, first);

      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        second,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, status: 'succeeded', artifacts: [] },
      });

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });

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
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: 'A running report cannot have result.artifacts' },
      });

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: ticket,
      });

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
        const { status, data: body }: AxiosResponse<any> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });

        const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
          ticket.id,
          headers,
        );

        expect({ status: getStatus, body: getBody }).toEqual({
          status: HttpStatusCodes.OK,
          body: ticket,
        });

        const found: Artifact[] = await API.listArtifactsByUrl(item.url, headers);

        expect(found).toEqual([]);
      },
    );

    it('should reject a valid artifact that comes with one that is not valid, and save neither', async function () {
      const other: CreateArtifactInput = buildArtifactInput();
      const invalid: object = { ...other, type: 'archive' };
      const report: object = { status: 'succeeded', result: { artifacts: [input, invalid] } };
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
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

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: ticket,
      });

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);
      const foundOther: Artifact[] = await API.listArtifactsByUrl(other.url, headers);

      expect(found).toEqual([]);
      expect(foundOther).toEqual([]);
    });

    it('should reject an artifact without a url with 400 and keep the run open', async function () {
      const { type, name }: CreateArtifactInput = input;
      const report: object = { status: 'succeeded', result: { artifacts: [{ type, name }] } };
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["body/result.artifacts[0] should have required property 'url'"]` },
      });

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: ticket,
      });
    });

    it('should reject more artifacts than the limit of a report with 400 and save none', async function () {
      const count: number = Artifacts.MAX_PER_TICKET + 1;
      const artifacts: CreateArtifactInput[] = Array.from({ length: count }, buildArtifactInput);
      const report: Record<string, unknown> = buildRunReport('succeeded', artifacts);
      const [{ url }]: CreateArtifactInput[] = artifacts;
      const { status, data: body }: AxiosResponse<any> = await API.reportRun(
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

      const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
        ticket.id,
        headers,
      );

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.OK,
        body: ticket,
      });

      const found: Artifact[] = await API.listArtifactsByUrl(url, headers);

      expect(found).toEqual([]);
    });
  });
});

describe('When a run reports artifacts for a ticket at its limit of artifacts', function () {
  const LIMIT: number = Artifacts.MAX_PER_TICKET;
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let input: CreateArtifactInput;
  let attached: Artifact[];
  let run: StationRecord;
  let ticket: Ticket;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    input = buildArtifactInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.stations;
    attached = await API.createArtifacts(LIMIT, headers);

    await API.attachArtifacts(ticket.id, attached, headers);
  });

  it('should reject a new artifact with 409, save nothing and keep the run open', async function () {
    const report: Record<string, unknown> = buildRunReport('succeeded', [input]);
    const expected: Ticket = { ...ticket, artifacts: attached };
    const { status, data: body }: AxiosResponse<any> = await API.reportRun(
      ticket.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.CONFLICT,
      body: {
        description: `Ticket '${ticket.id}' would have ${LIMIT + 1} artifacts; the limit is ${LIMIT}`,
      },
    });

    const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
      ticket.id,
      headers,
    );

    expect({ status: getStatus, body: getBody }).toEqual({
      status: HttpStatusCodes.OK,
      body: expected,
    });

    const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

    expect(found).toEqual([]);
  });

  it('should save neither of two new artifacts when the second passes the limit', async function () {
    const other: CreateArtifactInput = buildArtifactInput();
    const report: Record<string, unknown> = buildRunReport('succeeded', [input, other]);
    const [{ id: removed }, ...remaining]: Artifact[] = attached;
    const expected: Ticket = { ...ticket, artifacts: remaining };

    await API.detachArtifact(ticket.id, removed, headers);

    const { status, data: body }: AxiosResponse<any> = await API.reportRun(
      ticket.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.CONFLICT,
      body: {
        description: `Ticket '${ticket.id}' would have ${LIMIT + 1} artifacts; the limit is ${LIMIT}`,
      },
    });

    const { status: getStatus, data: getBody }: AxiosResponse<any> = await API.getTicketById(
      ticket.id,
      headers,
    );

    expect({ status: getStatus, body: getBody }).toEqual({
      status: HttpStatusCodes.OK,
      body: expected,
    });

    const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);
    const foundOther: Artifact[] = await API.listArtifactsByUrl(other.url, headers);

    expect(found).toEqual([]);
    expect(foundOther).toEqual([]);
  });

  it('should accept an artifact the ticket has with 200', async function () {
    const [{ type, name, url }]: Artifact[] = attached;
    const report: Record<string, unknown> = buildRunReport('succeeded', [{ type, name, url }]);
    const { status, data: body }: AxiosResponse<any> = await API.reportRun(
      ticket.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'succeeded', artifacts: [attached[0]] },
    });
  });

  it('should accept the rejected report again once an artifact is removed from the ticket', async function () {
    const report: Record<string, unknown> = buildRunReport('succeeded', [input]);
    const saved: Artifact = buildAgentArtifact(input);
    const [{ id: removed }]: Artifact[] = attached;

    await API.reportRun(ticket.id, run.id, report);
    await API.detachArtifact(ticket.id, removed, headers);

    const { status, data: body }: AxiosResponse<any> = await API.reportRun(
      ticket.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'succeeded', artifacts: [saved] },
    });
  });
});

describe('When a run reports artifacts with what the pipeline reads from its result', function () {
  let input: CreateArtifactInput;
  let pull: PullRequestRef;
  let saved: Artifact;

  beforeEach(function () {
    githubFake.reset();

    input = buildArtifactInput();
    saved = buildAgentArtifact(input);
    pull = newPullRequest();
  });

  it('should save the artifacts and the pull requests of a code run, and move the ticket on', async function () {
    const created: Ticket = await createTicket('R0');
    const [run]: StationRecord[] = created.stations;
    const pullRequests: Record<string, unknown> = codeResultOf([pull]);
    const report: object = { status: 'succeeded', result: { ...pullRequests, artifacts: [input] } };
    const { status, data: body }: AxiosResponse<any> = await API.reportRun(
      created.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'succeeded', artifacts: [saved] },
    });

    const { station, pull_requests, artifacts }: Ticket = await getTicket(created.id);

    expect({ station, pull_requests, artifacts }).toEqual({
      station: 'review',
      pull_requests: [shownPullRequestOf(pull)],
      artifacts: body.artifacts,
    });
  });

  it('should save the artifacts of a run that ends after its ticket is done, and keep the ticket done', async function () {
    const reviewing: Ticket = await inReview([pull]);
    const event: string = pullRequestEvent(pull, 'octocat');

    await deliver(event);

    const done: Ticket = await getTicket(reviewing.id);
    const run: StationRecord = done.stations[done.stations.length - 1];
    const reviews: Record<string, unknown> = reviewResultOf([pull]);
    const report: object = { status: 'succeeded', result: { ...reviews, artifacts: [input] } };
    const { status, data: body }: AxiosResponse<any> = await API.reportRun(done.id, run.id, report);

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'succeeded', artifacts: [saved] },
    });

    const expected: Ticket = {
      ...done,
      status: 'done',
      stations: [...done.stations.slice(0, -1), { ...run, status: 'succeeded' }],
      artifacts: body.artifacts,
    };

    const after: Ticket = await getTicket(done.id);

    expect(after).toEqual(expected);
  });
});

describe('When a run route is called without a request id', function () {
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let run: StationRecord;
  let ticket: Ticket;

  type Call = (sent: Record<string, string>) => Promise<AxiosResponse<any>>;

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
      const { status, data: body }: AxiosResponse<any> = await call(sent);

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
      const { status, data: body }: AxiosResponse<any> = await call(sent);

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

    const input: AxiosResponse<any> = await API.getRunInput(ticket.id, run.id, sent);
    const reported: AxiosResponse<any> = await API.reportRun(ticket.id, run.id, report, sent);

    expect({ status: input.status, body: input.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { task: expect.any(String) },
    });

    expect({ status: reported.status, body: reported.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { ...run, status: 'running', artifacts: [] },
    });
  });
});
