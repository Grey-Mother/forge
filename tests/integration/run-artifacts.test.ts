import {
  AttachArtifactInput,
  CreateTicketInput,
  RunInstructions,
  RunArtifact,
  RunResource,
  RunSummary,
  RunStatus,
  OpenGate,
  Ticket,
} from '../../src/servers/tickets/tickets.types';
import { CreateArtifactInput, ArtifactList } from '../../src/servers/artifacts/artifacts.types';
import { buildArtifactInput, buildRunReport, buildTicketInput } from '../utils/builders';
import { ArtifactSummary, Artifact } from '../../src/servers/artifacts/artifacts.types';
import { buildArtifactSummary, buildImageInput } from '../utils/builders';
import { Artifacts, Common, Headers } from '../../src/helpers/constants';
import { deliver, pullRequestEvent } from '../utils/hooks';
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
  let artifact: ArtifactSummary;
  let ref: AttachArtifactInput;
  let run: RunSummary;
  let ticket: Ticket;

  // NOTE: a ticket of unset risk waits for plan approval once its plan run succeeds
  function waitingWith(artifacts: ArtifactSummary[]): Ticket {
    const waiting: Ticket = {
      ...ticket,
      status: 'waiting',
      runs: [{ ...run, status: 'succeeded', finished: expect.any(String) }],
      gate: { id: expect.any(String), kind: 'plan_approval', created: expect.any(String) },
      gates: [
        {
          id: expect.any(String),
          ticket_id: ticket.id,
          kind: 'plan_approval',
          status: 'open',
          created: expect.any(String),
          modified: expect.any(String),
        },
      ],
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

  // NOTE: a report's item as the run answers it: the attached artifact's id, type and name, never its content
  function itemOf({ id, type, name }: ArtifactSummary): RunArtifact {
    const item: RunArtifact = { id, type, name };

    return item;
  }

  // NOTE: every artifact forge has, so a test can tell that a report created none
  async function countArtifacts(): Promise<number> {
    const { data: list }: AxiosResponse<ArtifactList> = await API.listArtifacts(
      { limit: 1 },
      headers,
    );

    const total: number = list.metadata.total;

    return total;
  }

  // NOTE: an artifact the agent made with POST /v1/artifacts before it reports
  async function createArtifact(
    input: CreateArtifactInput = buildArtifactInput(),
  ): Promise<ArtifactSummary> {
    const { data: created }: AxiosResponse<Artifact> = await API.createArtifact(input, headers);

    const summary: ArtifactSummary = buildArtifactSummary(created);

    return summary;
  }

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    artifact = await createArtifact();
    ref = { id: artifact.id };
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.runs;
  });

  describe('2xx', function () {
    it('should attach the artifact of the id, answer it as id, type and name, and create no artifact', async function () {
      const before: number = await countArtifacts();
      const report: Record<string, unknown> = buildRunReport('succeeded', [ref]);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(artifact)] }),
      });

      await expectTicket(waitingWith([artifact]));

      const after: number = await countArtifacts();

      expect(after).toBe(before);
    });

    it('should attach an image like any other artifact, with what it shows on the ticket', async function () {
      const image: ArtifactSummary = await createArtifact(buildImageInput());
      const report: Record<string, unknown> = buildRunReport('succeeded', [{ id: image.id }]);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(image)] }),
      });

      expect(image.image).toEqual({ stage: 'after', screen: 'Board', size: 'desktop' });

      await expectTicket(waitingWith([image]));
    });

    it('should answer the same items when the run is read', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [ref]);
      const { data: reported }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      const { status, data: body }: AxiosResponse<RunResource> = await API.getRun(
        ticket.id,
        run.id,
      );

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: reported });
      expect(body.result).toEqual({ artifacts: [itemOf(artifact)] });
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

        await expectTicket(waitingWith([]));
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
        const report: Record<string, unknown> = buildRunReport(reported, [ref]);
        const retry: RunSummary = {
          id: expect.any(String),
          station: 'plan',
          status: 'requested',
          attempt: 2,
          created: expect.any(String),
        };

        const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: answered(reported, { artifacts: [itemOf(artifact)] }),
        });

        await expectTicket({
          ...ticket,
          runs: [{ ...run, status: reported, finished: expect.any(String) }, retry],
          artifacts: [artifact],
          modified: expect.any(String),
        });
      },
    );

    it('should attach the new artifact and keep the one the ticket had, answering each in report order', async function () {
      const attached: ArtifactSummary = await createArtifact();
      const report: Record<string, unknown> = buildRunReport('succeeded', [
        ref,
        { id: attached.id },
      ]);

      await API.attachArtifact(ticket.id, { id: attached.id }, headers);

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(artifact), itemOf(attached)] }),
      });

      await expectTicket(waitingWith([attached, artifact]));
    });

    it('should attach an id that is in the report two times once, and answer both items', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [ref, ref]);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(artifact), itemOf(artifact)] }),
      });

      await expectTicket(waitingWith([artifact]));
    });

    it('should attach nothing for a second report on a run that ended', async function () {
      const first: Record<string, unknown> = buildRunReport('succeeded');
      const second: Record<string, unknown> = buildRunReport('failed', [ref]);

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

      await expectTicket(waitingWith([]));
    });
  });

  describe('4xx', function () {
    it.each([
      { name: 'an empty list of artifacts', count: 0 },
      { name: 'one artifact', count: 1 },
    ])('should reject a running report with $name with 400', async function ({ count }) {
      const artifacts: AttachArtifactInput[] = [ref].slice(0, count);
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
    });

    it('should reject an id that is no artifact with 400, attach nothing and keep the run open', async function () {
      const missingId: string = uuid();
      const report: Record<string, unknown> = buildRunReport('succeeded', [ref, { id: missingId }]);

      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `Artifact '${missingId}' does not exist` },
      });

      await expectTicket(ticket);
    });

    it.each([
      { field: 'type', value: 'plan' },
      { field: 'name', value: 'Plan' },
      { field: 'url', value: 'https://docs.example.com/plan' },
      { field: 'content', value: '# Plan' },
    ])(
      'should reject an item with $field with 400, create no artifact and keep the run open',
      async function ({ field, value }) {
        const before: number = await countArtifacts();
        const report: object = {
          status: 'succeeded',
          result: { artifacts: [{ ...ref, [field]: value }] },
        };

        const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: {
            description: `["body/result.artifacts[0] should NOT have additional properties '${field}'"]`,
          },
        });

        await expectTicket(ticket);

        const after: number = await countArtifacts();

        expect(after).toBe(before);
      },
    );

    it('should reject an artifact as the agent reported it before, without an id, with 400 and create none', async function () {
      const before: number = await countArtifacts();
      const report: object = {
        status: 'succeeded',
        result: {
          artifacts: [{ type: 'plan', name: 'Plan', url: 'https://docs.example.com/plan' }],
        },
      };

      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["body/result.artifacts[0] should NOT have additional properties 'type'","body/result.artifacts[0] should NOT have additional properties 'name'","body/result.artifacts[0] should NOT have additional properties 'url'","body/result.artifacts[0] should have required property 'id'"]`,
        },
      });

      await expectTicket(ticket);

      const after: number = await countArtifacts();

      expect(after).toBe(before);
    });

    it('should reject an id that is not a uuid with 400 and keep the run open', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [{ id: 'plan-1' }]);
      const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["body/result.artifacts[0].id should match format \\"uuid\\""]' },
      });

      await expectTicket(ticket);
    });

    // NOTE: a number and not the constant, so it fails when swagger.yaml keeps the old limit of 20
    it('should accept a report with 21 artifacts with 200 and attach them all', async function () {
      const created: Artifact[] = await API.createArtifacts(21, headers);
      const attached: ArtifactSummary[] = created.map(buildArtifactSummary);
      const refs: AttachArtifactInput[] = attached.map(({ id }) => ({ id }));
      const report: Record<string, unknown> = buildRunReport('succeeded', refs);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: attached.map(itemOf) }),
      });

      // NOTE: links made in the same millisecond are ordered by artifact id, so the order is the answer's
      const { data: updated }: AxiosResponse<Ticket> = await API.getTicketById(ticket.id, headers);
      const shown: string[] = updated.artifacts.map(({ id }) => id);
      const inOrder: ArtifactSummary[] = attached.toSorted(
        (a, b) => shown.indexOf(a.id) - shown.indexOf(b.id),
      );

      await expectTicket(waitingWith(inOrder));
    });

    it('should reject more artifacts than the limit of a report with 400 and attach none', async function () {
      const count: number = Artifacts.MAX_PER_TICKET + 1;
      const artifacts: AttachArtifactInput[] = Array.from({ length: count }, () => ref);
      const report: Record<string, unknown> = buildRunReport('succeeded', artifacts);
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
    });
  });

  describe('for a ticket at its limit of artifacts', function () {
    const LIMIT: number = Artifacts.MAX_PER_TICKET;
    let attached: ArtifactSummary[];

    beforeEach(async function () {
      const created: Artifact[] = await API.createArtifacts(LIMIT, headers);

      attached = created.map(buildArtifactSummary);

      await API.attachArtifacts(ticket.id, attached, headers);
    });

    it('should reject a new artifact with 409, attach nothing and keep the run open', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [ref]);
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
    });

    it('should attach neither of two new artifacts when the second passes the limit', async function () {
      const other: ArtifactSummary = await createArtifact();
      const report: Record<string, unknown> = buildRunReport('succeeded', [ref, { id: other.id }]);
      const [{ id: removed }, ...remaining]: ArtifactSummary[] = attached;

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
    });

    it('should accept an artifact the ticket has with 200', async function () {
      const [first]: ArtifactSummary[] = attached;
      const report: Record<string, unknown> = buildRunReport('succeeded', [{ id: first.id }]);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(first)] }),
      });

      await expectTicket(waitingWith(attached));
    });

    it('should accept the rejected report again once an artifact is removed from the ticket', async function () {
      const report: Record<string, unknown> = buildRunReport('succeeded', [ref]);
      const [{ id: removed }, ...remaining]: ArtifactSummary[] = attached;

      await API.reportRun(ticket.id, run.id, report);
      await API.detachArtifact(ticket.id, removed, headers);

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        report,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: answered('succeeded', { artifacts: [itemOf(artifact)] }),
      });

      await expectTicket(waitingWith([...remaining, artifact]));
    });
  });
});

describe('When a run reports artifacts as the pipeline moves its ticket', function () {
  let headers: Record<string, string>;
  let pull: PipelineUtils.PullRequestRef;
  let artifact: ArtifactSummary;
  let ref: AttachArtifactInput;
  let item: RunArtifact;

  // NOTE: a succeeded build run's report that opened the pull request and made the artifact
  function codeReportOf(opened: PipelineUtils.PullRequestRef, made: AttachArtifactInput): object {
    const result: Record<string, unknown> = {
      ...PipelineUtils.codeResultOf([opened]),
      artifacts: [made],
    };

    const report: object = { status: 'succeeded', result };

    return report;
  }

  async function expectTicket(id: string, expected: Ticket): Promise<void> {
    const { status, data: body }: AxiosResponse<Ticket> = await API.getTicketById(id, headers);

    expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: expected });
  }

  // NOTE: the run as a report answers it; forge sets its times
  function answered(
    ticket: Ticket,
    run: RunSummary,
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

  beforeEach(async function () {
    githubFake.reset();

    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };

    const { data: created }: AxiosResponse<Artifact> = await API.createArtifact(
      buildArtifactInput(),
      headers,
    );

    artifact = buildArtifactSummary(created);
    ref = { id: artifact.id };
    item = { id: artifact.id, type: artifact.type, name: artifact.name };
    pull = PipelineUtils.newPullRequest();
  });

  it('should attach the artifacts and save the pull requests of a build run, and move the ticket on', async function () {
    const created: Ticket = await PipelineUtils.atBuild();
    const [plan, run]: RunSummary[] = created.runs;
    const report: object = codeReportOf(pull, ref);
    const review: RunSummary = {
      id: expect.any(String),
      station: 'review',
      status: 'requested',
      attempt: 1,
      created: expect.any(String),
    };

    const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
      created.id,
      run.id,
      report,
    );

    await PipelineUtils.checked(created.id);
    await expectTicket(created.id, {
      ...created,
      station: 'review',
      runs: [plan, { ...run, status: 'succeeded', finished: expect.any(String) }, review],
      pull_requests: [PipelineUtils.shownPullRequestOf(pull)],
      artifacts: [artifact],
      // NOTE: a ticket that changes station lands at the top of its new column
      rank: expect.any(Number),
      modified: expect.any(String),
    });

    const result: Record<string, unknown> = {
      ...PipelineUtils.codeResultOf([pull]),
      artifacts: [item],
    };

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: answered(created, run, 'succeeded', result),
    });
  });

  it('should attach nothing for a report on a cancelled ticket', async function () {
    const waiting: Ticket = await PipelineUtils.atPlanApproval();
    const gate: OpenGate = PipelineUtils.openGateOf(waiting);
    const [run]: RunSummary[] = waiting.runs;
    const report: Record<string, unknown> = buildRunReport('failed', [ref]);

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
      gates: PipelineUtils.gatesAfter(waiting, 'rejected'),
      modified: expect.any(String),
    });
  });

  it('should attach the artifacts of a run that ends after its ticket is done, and keep the ticket done', async function () {
    const reviewing: Ticket = await PipelineUtils.inReview([pull]);
    const event: string = pullRequestEvent(pull, 'octocat');

    await deliver(event);

    const done: Ticket = await PipelineUtils.getTicket(reviewing.id);
    const run: RunSummary = done.runs[done.runs.length - 1];
    const reviews: Record<string, unknown> = PipelineUtils.reviewResultOf([pull]);
    const report: object = { status: 'succeeded', result: { ...reviews, artifacts: [ref] } };
    const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
      done.id,
      run.id,
      report,
    );

    await expectTicket(done.id, {
      ...done,
      status: 'done',
      runs: [
        ...done.runs.slice(0, -1),
        { ...run, status: 'succeeded', finished: expect.any(String) },
      ],
      artifacts: [artifact],
    });

    expect({ status, body }).toEqual({
      status: HttpStatusCodes.OK,
      body: answered(done, run, 'succeeded', { ...reviews, artifacts: [item] }),
    });
  });
});

describe('When a run route is called without a request id', function () {
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let run: RunSummary;
  let ticket: Ticket;

  type Call = (sent: Record<string, string>) => Promise<AxiosResponse<unknown>>;

  const cases: { endpoint: string; call: Call }[] = [
    {
      endpoint: 'GET /v1/tickets/:id/runs/:run_id/instructions',
      call: (sent: Record<string, string>) => API.getRunInstructions(ticket.id, run.id, sent),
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
    [run] = ticket.runs;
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

    const expected: RunInstructions = await PipelineUtils.getInstructions('plan', ticket);
    const instructions: AxiosResponse<RunInstructions> = await API.getRunInstructions(
      ticket.id,
      run.id,
      sent,
    );

    const reported: AxiosResponse<RunResource> = await API.reportRun(
      ticket.id,
      run.id,
      report,
      sent,
    );

    expect({ status: instructions.status, body: instructions.data }).toEqual({
      status: HttpStatusCodes.OK,
      body: expected,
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
