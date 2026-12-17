import { CreateTicketInput, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { RunArtifact, RunResource, RunStatus } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { buildArtifactInput, buildRunReport, buildTicketInput } from '../utils/builders';
import { RunInstructions } from '../../src/servers/tickets/tickets.types';
import { Artifacts, Common, Headers } from '../../src/helpers/constants';
import { OpenGate } from '../../src/servers/tickets/tickets.types';
import { deliver, pullRequestEvent } from '../utils/hooks';
import { buildAgentArtifact } from '../utils/builders';
import * as PipelineUtils from '../utils/pipeline';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import { randomUUID as uuid } from 'crypto';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import API from '../utils/api';

// NOTE: forge's clock: a running report sets started, the report that ends the run finished
function timesOf(status: RunStatus): Record<string, unknown> {
  const times: Record<string, unknown> =
    status === 'running' ? { started: expect.any(String) } : { finished: expect.any(String) };

  return times;
}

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

  // NOTE: answers the ticket it checked, so a test can read the ids of its artifacts
  async function expectTicket(expected: Ticket): Promise<Ticket> {
    const { status, data: body }: AxiosResponse<Ticket> = await API.getTicketById(
      ticket.id,
      headers,
    );

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });

    return body;
  }

  // NOTE: the run as a report answers it; forge sets its times
  function answered(status: RunStatus, result?: Record<string, unknown>): RunResource {
    const resource: RunResource = {
      ...run,
      ticket_id: ticket.id,
      status,
      ...(result && { result }),
      ...timesOf(status),
      created: expect.any(String),
      modified: expect.any(String),
    };

    return resource;
  }

  // NOTE: a report's item as the run answers it, with the id of the artifact it was saved as
  function itemOf({ id }: Artifact, { type, name, url }: CreateArtifactInput): RunArtifact {
    const item: RunArtifact = { id, type, name, url };

    return item;
  }

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    input = buildArtifactInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.stations;
  });

  describe('2xx', function () {
    it('should save a new artifact as the agent, answer the run with its id and show the artifact on the ticket', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      const expected: Ticket = waitingWith([saved]);
      const {
        artifacts: [artifact],
      }: Ticket = await expectTicket(expected);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(artifact, input)] }),
      });
    });

    it('should drop U+0000 from the name of an artifact', async function () {
      const item: CreateArtifactInput = { ...input, name: `${input.name}\u0000` };
      const report: Record<string, unknown> = buildRunReport('succeeded', [item]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      const expected: Ticket = waitingWith([saved]);
      const {
        artifacts: [artifact],
      }: Ticket = await expectTicket(expected);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(artifact, input)] }),
      });
    });

    it('should attach the artifact that has the url, unchanged, answer it as saved and save no other', async function () {
      const { data: existing }: AxiosResponse<Artifact> = await API.createArtifact(input, headers);
      const item: CreateArtifactInput = { type: 'link', name: 'Another name', url: input.url };
      const report: Record<string, unknown> = buildRunReport('succeeded', [item]);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(existing, existing)] }),
      });

      const expected: Ticket = waitingWith([existing]);

      await expectTicket(expected);

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([existing]);
    });

    it.each([
      { name: 'no result', report: { status: 'succeeded' }, result: undefined },
      {
        name: 'a result without artifacts',
        report: { status: 'succeeded', result: { title: 'Plan' } },
        result: { title: 'Plan' },
      },
      {
        name: 'a result that is not an object',
        report: { status: 'succeeded', result: 'Plan' },
        result: undefined,
      },
      {
        name: 'an empty list of artifacts',
        report: { status: 'succeeded', result: { artifacts: [] } },
        result: { artifacts: [] },
      },
    ])(
      'should record a report with $name, answer its result and attach no artifacts',
      async function ({ report, result }) {
        const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: answered('succeeded', result),
        });

        const expected: Ticket = waitingWith([]);

        await expectTicket(expected);
      },
    );

    it('should record a running report without result.artifacts, and answer no result and no error', async function () {
      const report: Record<string, unknown> = buildRunReport('running');
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('running'),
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

        const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        const saved: Artifact = buildAgentArtifact(input);
        const {
          artifacts: [artifact],
        }: Ticket = await expectTicket({
          ...ticket,
          stations: [{ ...run, status: reported }, retry],
          artifacts: [saved],
          modified: expect.any(String),
        });

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: answered(reported, { artifacts: [itemOf(artifact, input)] }),
        });
      },
    );

    it('should attach the new artifact and keep the one the ticket had', async function () {
      const { data: attached }: AxiosResponse<Artifact> = await API.createArtifact(input, headers);
      const other: CreateArtifactInput = buildArtifactInput();
      const report: Record<string, unknown> = buildRunReport('succeeded', [other, input]);
      const saved: Artifact = buildAgentArtifact(other);

      await API.attachArtifact(ticket.id, { id: attached.id }, headers);

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      const expected: Ticket = waitingWith([attached, saved]);
      const {
        artifacts: [, artifact],
      }: Ticket = await expectTicket(expected);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', {
          artifacts: [itemOf(artifact, other), itemOf(attached, input)],
        }),
      });
    });

    it('should save one artifact and one link for a url that is in the report two times', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [input, input]);
      const saved: Artifact = buildAgentArtifact(input);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      const expected: Ticket = waitingWith([saved]);
      const {
        artifacts: [artifact],
      }: Ticket = await expectTicket(expected);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', {
          artifacts: [itemOf(artifact, input), itemOf(artifact, input)],
        }),
      });

      const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

      expect(found).toEqual([saved]);
    });

    it('should save nothing for a second report on a run that ended', async function () {
      const first: Record<string, unknown> = buildRunReport('succeeded');
      const second: Record<string, unknown> = buildRunReport('failed', [input]);

      const { data: stored }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        first,
      );

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        second,
      );

      expect(stored).toEqual(answered('succeeded'));
      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: stored });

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
      const [first]: Artifact[] = attached;
      const { type, name, url }: Artifact = first;
      const report: Record<string, unknown> = buildRunReport('succeeded', [{ type, name, url }]);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(first, first)] }),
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

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      const expected: Ticket = waitingWith([...remaining, saved]);
      const { artifacts }: Ticket = await expectTicket(expected);
      const artifact: Artifact = artifacts[artifacts.length - 1];

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(artifact, input)] }),
      });
    });
  });
});

describe('When a run reports artifacts as the pipeline moves its ticket', function () {
  let headers: Record<string, string>;
  let input: CreateArtifactInput;
  let pull: PipelineUtils.PullRequestRef;
  let saved: Artifact;

  // NOTE: a succeeded build run's report that opened the pull request and made the artifact
  function codeReportOf(opened: PipelineUtils.PullRequestRef, made: CreateArtifactInput): object {
    const result: Record<string, unknown> = {
      ...PipelineUtils.codeResultOf([opened]),
      artifacts: [made],
    };

    const report: object = { status: 'succeeded', result };

    return report;
  }

  // NOTE: answers the ticket it checked, so a test can read the ids of its artifacts
  async function expectTicket(id: string, expected: Ticket): Promise<Ticket> {
    const { status, data: body }: AxiosResponse<Ticket> = await API.getTicketById(id, headers);

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });

    return body;
  }

  // NOTE: the run as a report answers it; forge sets its times
  function answered(
    ticket: Ticket,
    run: StationRecord,
    status: RunStatus,
    result?: Record<string, unknown>,
  ): RunResource {
    const resource: RunResource = {
      ...run,
      ticket_id: ticket.id,
      status,
      ...(result && { result }),
      ...timesOf(status),
      created: expect.any(String),
      modified: expect.any(String),
    };

    return resource;
  }

  // NOTE: the agent's item as stored, with the id of the artifact it was saved as
  function itemOf({ id }: Artifact): RunArtifact {
    const { type, name, url }: CreateArtifactInput = input;
    const item: RunArtifact = { id, type, name, url };

    return item;
  }

  beforeEach(function () {
    githubFake.reset();

    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    input = buildArtifactInput();
    saved = buildAgentArtifact(input);
    pull = PipelineUtils.newPullRequest();
  });

  it('should save the artifacts and the pull requests of a build run, and move the ticket on', async function () {
    const created: Ticket = await PipelineUtils.createTicket('R0');
    const [run]: StationRecord[] = created.stations;
    const report: object = codeReportOf(pull, input);
    const review: StationRecord = {
      id: expect.any(String),
      name: 'review',
      status: 'requested',
      attempt: 1,
    };

    const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
      created.id,
      run.id,
      report,
    );

    const {
      artifacts: [artifact],
    }: Ticket = await expectTicket(created.id, {
      ...created,
      station: 'review',
      stations: [{ ...run, status: 'succeeded' }, review],
      pull_requests: [PipelineUtils.shownPullRequestOf(pull)],
      artifacts: [saved],
      // NOTE: a ticket that changes station lands at the top of its new column
      rank: expect.any(Number),
      modified: expect.any(String),
    });

    const result: Record<string, unknown> = {
      ...PipelineUtils.codeResultOf([pull]),
      artifacts: [itemOf(artifact)],
    };

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: answered(created, run, 'succeeded', result),
    });
  });

  it('should keep result.artifacts, each with its id, in the output document the next run reads', async function () {
    const created: Ticket = await PipelineUtils.createTicket('R0');
    const [run]: StationRecord[] = created.stations;
    const report: object = codeReportOf(pull, input);

    await API.reportRun(created.id, run.id, report);

    const { stations, artifacts }: Ticket = await PipelineUtils.getTicket(created.id);
    const [, review]: StationRecord[] = stations;
    const [artifact]: Artifact[] = artifacts;
    const reviewStation: RunInstructions = await PipelineUtils.getRunInstructions('review');
    const result: Record<string, unknown> = {
      ...PipelineUtils.codeResultOf([pull]),
      artifacts: [itemOf(artifact)],
    };

    const { status, data: body }: AxiosResponse<unknown> = await API.getRunPrompt(
      created.id,
      review.id,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: { status: 'succeeded', result, instructions: reviewStation },
    });
  });

  it('should save no artifact and no link for a report on a cancelled ticket', async function () {
    const waiting: Ticket = await PipelineUtils.atPlanApproval();
    const gate: OpenGate = PipelineUtils.openGateOf(waiting);
    const [run]: StationRecord[] = waiting.stations;
    const report: Record<string, unknown> = buildRunReport('failed', [input]);

    await API.decideGate(gate.id, { status: 'rejected' }, headers);

    const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
      waiting.id,
      run.id,
      report,
    );

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: answered(waiting, run, 'succeeded', {
        title: 'Remove the flag',
        repos: [],
        plan_md: '## Goal',
      }),
    });

    // NOTE: a cancelled ticket waits at no gate, so the ticket has none
    const { gate: _gate, ...withoutGate }: Ticket = waiting;

    await expectTicket(waiting.id, {
      ...withoutGate,
      status: 'cancelled',
      modified: expect.any(String),
    });

    const found: Artifact[] = await API.listArtifactsByUrl(input.url, headers);

    expect(found).toEqual([]);
  });

  it('should save the artifacts of a run that ends after its ticket is done, and keep the ticket done', async function () {
    const reviewing: Ticket = await PipelineUtils.inReview([pull]);
    const event: string = pullRequestEvent(pull, 'octocat');

    await deliver(event);

    const done: Ticket = await PipelineUtils.getTicket(reviewing.id);
    const run: StationRecord = done.stations[done.stations.length - 1];
    const reviews: Record<string, unknown> = PipelineUtils.reviewResultOf([pull]);
    const report: object = { status: 'succeeded', result: { ...reviews, artifacts: [input] } };
    const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
      done.id,
      run.id,
      report,
    );

    const {
      artifacts: [artifact],
    }: Ticket = await expectTicket(done.id, {
      ...done,
      status: 'done',
      stations: [...done.stations.slice(0, -1), { ...run, status: 'succeeded' }],
      artifacts: [saved],
    });

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: answered(done, run, 'succeeded', { ...reviews, artifacts: [itemOf(artifact)] }),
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
      endpoint: 'GET /v1/tickets/:id/runs/:run_id/prompt',
      call: (sent: Record<string, string>) => API.getRunPrompt(ticket.id, run.id, sent),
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

    const planStation: RunInstructions = await PipelineUtils.getRunInstructions('plan');
    const prompt: AxiosResponse<unknown> = await API.getRunPrompt(ticket.id, run.id, sent);
    const reported: AxiosResponse<RunResource> = await API.reportRun(
      ticket.id,
      run.id,
      report,
      sent,
    );

    expect({ status: prompt.status, body: prompt.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: { task: expect.any(String), instructions: planStation },
    });

    expect({ status: reported.status, body: reported.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: {
        ...run,
        ticket_id: ticket.id,
        status: 'running',
        started: expect.any(String),
        created: expect.any(String),
        modified: expect.any(String),
      },
    });
  });
});
