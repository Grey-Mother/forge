import { CreateTicketInput, StationRequested } from '../../src/servers/tickets/tickets.types';
import { TicketList, TicketSummary } from '../../src/servers/tickets/tickets.types';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { RunSummary, Ticket } from '../../src/servers/tickets/tickets.types';
import { RunRow } from '../../src/integrations/postgres/postgres.types';
import { Common, Headers } from '../../src/helpers/constants';
import { getPipeline, succeed, summaryOf } from '../utils/pipeline';
import { deleteTickets } from '../utils/teardown';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import listener from '../utils/kafka';
import { AxiosResponse } from 'axios';
import githubFake from '../utils/github';
import API from '../utils/api';
import DB, { OLD_KEY_PREFIX } from '../utils/db';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await githubFake.stop();
  await deleteTickets();
  await DB.close();
});

describe('POST /v1/tickets', function () {
  const UUID_PATTERN: RegExp = /^[0-9a-f-]{36}$/;
  const KEY_PATTERN: RegExp = new RegExp(`^${process.env.TICKET_KEY_PREFIX}-\\d+$`);
  const CLOCK_DRIFT_MS: number = 1_000;

  let ticketInput: CreateTicketInput & { repositories: string[] };
  let headers: Record<string, string>;
  let userId: string;
  let pipeline: Pipeline;

  beforeAll(async function () {
    ticketInput = {
      title: 'Remove the legacy checkout flag',
      description: 'The flag has been fully rolled out since March.',
      origin: 'api',
      repositories: ['Grey-Mother/forge'],
      dod: ['The flag is removed from the code and the config'],
    };

    pipeline = await getPipeline();

    await listener.start();
  });

  afterAll(async function () {
    await listener.stop();
  });

  beforeEach(function () {
    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
  });

  describe('2xx', function () {
    it('should create a ticket with only the required fields, start its plan and return 201', async function () {
      const before: number = Date.now();
      const { status, data: body } = await API.createTicket(ticketInput, headers);

      const created: number = new Date(body.created).getTime();
      const after: number = Date.now();

      expect(created).toBeGreaterThanOrEqual(before);
      expect(created).toBeLessThanOrEqual(after);

      const expected: Ticket = {
        ...ticketInput,
        id: expect.stringMatching(UUID_PATTERN),
        key: expect.stringMatching(KEY_PATTERN),
        type: 'triage',
        status: 'in_progress',
        // NOTE: the default organization, GITHUB_ORG, as the request names none
        organization: 'grey-mother',
        tags: [],
        pipeline: {
          id: expect.stringMatching(UUID_PATTERN),
          config: pipeline.config,
          version: pipeline.version,
        },
        user_id: userId,
        station: 'plan',
        runs: [
          {
            id: expect.stringMatching(UUID_PATTERN),
            station: 'plan',
            status: 'requested',
            attempt: 1,
            created: expect.any(String),
          },
        ],
        gates: [],
        pull_requests: [],
        artifacts: [],
        waits_for: [],
        waited_for_by: [],
        auto_approve: false,
        rank: expect.any(Number),
        cost_usd: 0,
        created: expect.any(String),
        modified: expect.any(String),
      };

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });

      const events: StationRequested[] = await listener.waitFor(body.id, 1);
      const expectedEvent: StationRequested = {
        run_id: body.runs[0].id,
        ticket_id: body.id,
        ticket_key: body.key,
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: ticketInput.repositories,
        organization: 'grey-mother',
      };

      expect(events).toEqual([expectedEvent]);
    });

    it('should save a ticket under the organization it names, in lower case, and read it back', async function () {
      const input: CreateTicketInput = { ...ticketInput, organization: 'GREY-Mother' };
      const { status, data: body } = await API.createTicket(input, headers);
      const { data: read } = await API.getTicketById(body.id, headers);

      expect({ status, organization: body.organization, read: read.organization }).toEqual({
        status: HttpStatusCodes.CREATED,
        organization: 'grey-mother',
        read: 'grey-mother',
      });
    });

    it.each([{ level: 'R0' }, { level: 'R3' }] as const)(
      'should plan an $level ticket sent without repositories or a user, and return 201',
      async function ({ level }) {
        const { repositories: _repositories, ...rest } = ticketInput;
        const { [Headers.X_USER_ID]: _user, ...sent } = headers;

        const { status, data: body } = await API.createTicket({ ...rest, risk: { level } }, sent);

        expect({ status, body }).toMatchObject({
          status: HttpStatusCodes.CREATED,
          body: { station: 'plan', repositories: [], user_id: 'anonymous' },
        });
        await expect(listener.waitFor(body.id, 1)).resolves.toMatchObject([
          { run_id: body.runs[0].id, station: 'plan', agent_type: 'plan', repositories: [] },
        ]);
      },
    );

    it('should give the build the repositories the plan of an R0 ticket reports', async function () {
      const { repositories: _repositories, ...rest } = ticketInput;
      const input: CreateTicketInput = { ...rest, risk: { level: 'R0' } };
      const { data: created } = await API.createTicket(input, headers);
      const repositories: string[] = ['Grey-Mother/forge'];

      const planned: Ticket = await succeed(created, 'plan', { repositories });

      expect(planned).toMatchObject({ station: 'build', repositories });
      await expect(listener.waitFor(created.id, 2)).resolves.toMatchObject([
        { station: 'plan', repositories: [] },
        { station: 'build', agent_type: 'code', repositories },
      ]);
    });

    it('should start an R0 ticket with repositories at plan and return 201', async function () {
      const input: CreateTicketInput = { ...ticketInput, risk: { level: 'R0' } };

      const { status, data: body } = await API.createTicket(input, headers);

      expect({ status, body }).toMatchObject({
        status: HttpStatusCodes.CREATED,
        body: {
          status: 'in_progress',
          station: 'plan',
          repositories: ticketInput.repositories,
          runs: [{ station: 'plan', status: 'requested', attempt: 1 }],
        },
      });
      await expect(listener.waitFor(body.id, 1)).resolves.toMatchObject([
        { run_id: body.runs[0].id, station: 'plan', agent_type: 'plan' },
      ]);
    });

    it('should save a ticket to the backlog with status ready, with no run and no event', async function () {
      const input: CreateTicketInput = { ...ticketInput, status: 'ready' };

      const { status, data: body } = await API.createTicket(input, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CREATED,
        body: {
          ...ticketInput,
          id: expect.stringMatching(UUID_PATTERN),
          key: expect.stringMatching(KEY_PATTERN),
          type: 'triage',
          status: 'ready',
          organization: 'grey-mother',
          tags: [],
          pipeline: {
            id: expect.stringMatching(UUID_PATTERN),
            config: pipeline.config,
            version: pipeline.version,
          },
          user_id: userId,
          station: 'intake',
          runs: [],
          gates: [],
          pull_requests: [],
          artifacts: [],
          waits_for: [],
          waited_for_by: [],
          cost_usd: 0,
          auto_approve: false,
          rank: -new Date(body.created).getTime(),
          created: expect.any(String),
          modified: body.created,
        },
      });

      const stored: AxiosResponse<Ticket> = await API.getTicketById(body.id, headers);
      const events: StationRequested[] = await listener.settled(body.id);

      expect({ status: stored.status, body: stored.data }).toEqual({
        status: HttpStatusCodes.OK,
        body,
      });
      expect(events).toEqual([]);
    });

    it('should put a ticket inserted without a rank, as an older pod does, at the top', async function () {
      const OLD_KEY_PATTERN: RegExp = new RegExp(`^${OLD_KEY_PREFIX}-\\d+$`);
      const input: CreateTicketInput = { ...ticketInput, status: 'ready' };
      const { data: ticket }: AxiosResponse<Ticket> = await API.createTicket(input, headers);
      const before: number = Date.now();
      const id: string = await DB.copyTicketWithoutRank(ticket.id);
      const after: number = Date.now();
      const { status, data: body }: AxiosResponse<Ticket> = await API.getTicketById(id, headers);

      // NOTE: deleted before the checks, so a failed one leaves no copy behind
      await API.deleteTicketById(id, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...ticket,
          id,
          key: expect.stringMatching(OLD_KEY_PATTERN),
          rank: expect.any(Number),
        },
      });
      // NOTE: the rank comes from the database clock, which may drift a little from this one
      expect(body.rank).toBeGreaterThanOrEqual(-after - CLOCK_DRIFT_MS);
      expect(body.rank).toBeLessThanOrEqual(-before + CLOCK_DRIFT_MS);
    });

    it('should create a ticket with every field and return 201', async function () {
      const input: CreateTicketInput = {
        ...ticketInput,
        type: 'chore',
        risk: { level: 'R1', reason: 'Copy change only' },
        tags: ['cleanup'],
        priority: 'medium',
        project_id: uuid(),
      };

      const { status, data: body } = await API.createTicket(input, headers);

      expect({ status, body }).toMatchObject({ status: HttpStatusCodes.CREATED, body: input });
    });

    it('should give parallel creates unique keys', async function () {
      const creates: number = 10;
      const responses = await Promise.all(
        Array.from({ length: creates }, () => API.createTicket(ticketInput, headers)),
      );

      const keys: Set<string> = new Set(responses.map(({ data: body }) => body.key));

      expect(responses.map(({ status }) => status)).toEqual(
        Array.from({ length: creates }, () => HttpStatusCodes.CREATED),
      );
      expect(keys.size).toBe(creates);
    });
  });

  describe('4xx', function () {
    it('should reject a body without the required fields with 400', async function () {
      const { status, data: body } = await API.createTicket({}, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["body should have required property 'title'","body should have required property 'description'","body should have required property 'origin'","body should have required property 'dod'"]`,
        },
      });
    });

    // NOTE: a Buffer, as axios would turn a text that is not JSON into a JSON string
    it.each([
      { name: 'a value without quotes', text: '{"title":supersecretoken}' },
      { name: 'an object that never ends', text: '{"title":"supersecretoken"' },
      { name: 'a text that is no object', text: 'supersecretoken' },
    ])('should reject $name with 400, without repeating it', async function ({ text }) {
      const { status, data: body } = await API.createTicket(Buffer.from(text), headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: 'The body is not valid JSON' },
      });
    });

    it.each([
      {
        name: 'an empty title',
        change: { title: '' },
        description: '["body/title should NOT be shorter than 1 characters"]',
      },
      {
        name: 'a title longer than 300 characters',
        change: { title: 'a'.repeat(301) },
        description: '["body/title should NOT be longer than 300 characters"]',
      },
      {
        name: 'a title that is not a string',
        change: { title: 1 },
        description: '["body/title should be string"]',
      },
      {
        name: 'a tag longer than 100 characters',
        change: { tags: ['a'.repeat(101)] },
        description: '["body/tags[0] should NOT be longer than 100 characters"]',
      },
      {
        name: 'a missing description',
        change: { description: undefined },
        description: `["body should have required property 'description'"]`,
      },
      {
        name: 'an empty description',
        change: { description: '' },
        description: '["body/description should NOT be shorter than 1 characters"]',
      },
      {
        name: 'a missing origin',
        change: { origin: undefined },
        description: `["body should have required property 'origin'"]`,
      },
      {
        name: 'a repository named ..',
        change: { repositories: ['Grey-Mother/..'] },
        description:
          '["body/repositories[0] should match pattern \\"^[A-Za-z0-9-]+/(?!\\\\.\\\\.?$)[A-Za-z0-9._-]+$\\""]',
      },
      {
        name: 'a missing dod',
        change: { dod: undefined },
        description: `["body should have required property 'dod'"]`,
      },
      {
        name: 'an empty dod',
        change: { dod: [] },
        description: '["body/dod should NOT have fewer than 1 items"]',
      },
      {
        name: 'an unknown type',
        change: { type: 'epic' },
        description:
          '["body/type should be equal to one of the allowed values [feature,bug,chore,triage]"]',
      },
      {
        name: 'an unknown risk level',
        change: { risk: { level: 'R4' } },
        description:
          '["body/risk.level should be equal to one of the allowed values [R0,R1,R2,R3]"]',
      },
      {
        name: 'a status it cannot be created at',
        change: { status: 'done' },
        description:
          '["body/status should be equal to one of the allowed values [ready,in_progress]"]',
      },
      {
        name: 'an organization that is not a GitHub login',
        change: { organization: 'grey_mother/forge' },
        description:
          '["body/organization should match pattern \\"^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$\\""]',
      },
      {
        name: 'an organization forge has no GitHub App for',
        change: { organization: 'acme', repositories: [] },
        description: "'acme' is not an organization forge is connected to: grey-mother",
      },
      {
        name: "a repository of another organization than the ticket's",
        change: { repositories: ['Grey-Mother/forge', 'acme/billing'] },
        description:
          "The ticket belongs to the organization 'grey-mother', so it cannot take a repository of another: acme/billing",
      },
      {
        name: 'a read-only field',
        change: { pipeline: { id: uuid() } },
        description: `["body should NOT have additional properties 'pipeline'"]`,
      },
      {
        name: 'a user_id in the body',
        change: { user_id: uuid() },
        description: `["body should NOT have additional properties 'user_id'"]`,
      },
    ])('should reject $name with 400', async function ({ change, description }) {
      const request = { ...ticketInput, ...change };

      const { status, data: body } = await API.createTicket(request, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });

    it('should reject a missing x-request-id with 400', async function () {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest } = headers;

      const { status, data: body } = await API.createTicket(ticketInput, rest);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });
  });
});

describe('GET /v1/tickets', function () {
  const PAGE_SIZE: number = 2;

  let headers: Record<string, string>;
  let otherUserTicket: TicketSummary;
  let seeded: TicketSummary[];
  let otherUserId: string;
  let projectId: string;
  let userId: string;
  let tag: string;

  // NOTE: the table holds tickets of other tests, so every list is narrowed to this run's user
  const listTickets = (params: Record<string, unknown> = {}): Promise<AxiosResponse<any>> =>
    API.listTickets({ user_id: userId, ...params }, headers);

  // NOTE: in the order the API should return for a sort: by the field, then by id
  const sortBy = (summaries: TicketSummary[], sort: string = '-created'): TicketSummary[] => {
    const field: 'created' | 'modified' = sort.endsWith('created') ? 'created' : 'modified';
    const direction: number = sort.startsWith('-') ? -1 : 1;

    const sorted: TicketSummary[] = [...summaries].sort(
      (a: TicketSummary, b: TicketSummary): number =>
        direction * (a[field].localeCompare(b[field]) || a.id.localeCompare(b.id)),
    );

    return sorted;
  };

  beforeAll(async function () {
    userId = uuid();
    otherUserId = uuid();
    projectId = uuid();
    tag = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };

    const ticketInput: CreateTicketInput = {
      title: 'Remove the legacy checkout flag',
      description: 'The flag has been fully rolled out since March.',
      origin: 'api',
      repositories: ['Grey-Mother/forge'],
      dod: ['The flag is removed from the code and the config'],
    };

    const inputs: CreateTicketInput[] = [
      ticketInput,
      {
        ...ticketInput,
        risk: { level: 'R1' },
        tags: ['first', tag, 'last'],
        project_id: projectId,
      },
      { ...ticketInput, risk: { level: 'R2' }, tags: [tag] },
      { ...ticketInput, risk: { level: 'R1' }, project_id: projectId },
      ticketInput,
    ];

    // NOTE: created in parallel, so some may share a timestamp and then only the id orders them
    const responses: AxiosResponse<any>[] = await Promise.all(
      inputs.map((input: CreateTicketInput) =>
        API.createTicket(input, { ...headers, [Headers.X_USER_ID]: userId }),
      ),
    );

    const { data: otherUserCreated } = await API.createTicket(
      { ...ticketInput, tags: [tag] },
      { ...headers, [Headers.X_USER_ID]: otherUserId },
    );

    seeded = responses.map(({ data: ticket }) => summaryOf(ticket));
    otherUserTicket = summaryOf(otherUserCreated);
  });

  describe('2xx', function () {
    it('should return the newest tickets first with the default paging and no runs', async function () {
      const { status, data: body } = await API.listTickets({}, headers);

      const createdValues: string[] = body.data.map(({ created }: TicketSummary) => created);
      const withRuns: unknown[] = body.data.filter((item: object) => 'runs' in item);

      expect({ status, metadata: body.metadata }).toEqual({
        status: HttpStatusCodes.OK,
        metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: expect.any(Number) },
      });
      expect(Object.keys(body)).toEqual(['metadata', 'data']);
      expect(body.metadata.total).toBeGreaterThan(seeded.length);
      expect(body.data.length).toBe(Math.min(body.metadata.total, Common.DEFAULT_PAGE_SIZE));
      expect(createdValues).toEqual([...createdValues].sort().reverse());
      expect(withRuns).toEqual([]);
    });

    it.each([
      { name: 'user_id, whoever makes the request', params: () => ({}), expected: [0, 1, 2, 3, 4] },
      { name: 'status', params: () => ({ status: 'in_progress' }), expected: [0, 1, 2, 3, 4] },
      { name: 'another status', params: () => ({ status: 'done' }), expected: [] },
      { name: 'a status created tickets leave', params: () => ({ status: 'ready' }), expected: [] },
      { name: 'station', params: () => ({ station: 'plan' }), expected: [0, 1, 2, 3, 4] },
      { name: 'another station', params: () => ({ station: 'build' }), expected: [] },
      {
        name: 'a station created tickets leave',
        params: () => ({ station: 'intake' }),
        expected: [],
      },
      { name: 'risk R1', params: () => ({ risk: 'R1' }), expected: [1, 3] },
      { name: 'risk R2', params: () => ({ risk: 'R2' }), expected: [2] },
      { name: 'a risk no ticket has', params: () => ({ risk: 'R3' }), expected: [] },
      { name: 'tag', params: () => ({ tag }), expected: [1, 2] },
      { name: 'a tag among several', params: () => ({ tag: 'last' }), expected: [1] },
      { name: 'a tag no ticket has', params: () => ({ tag: uuid() }), expected: [] },
      { name: 'project_id', params: () => ({ project_id: projectId }), expected: [1, 3] },
      { name: 'another project_id', params: () => ({ project_id: uuid() }), expected: [] },
      {
        name: 'organization, in any letters',
        params: () => ({ organization: 'Grey-MOTHER' }),
        expected: [0, 1, 2, 3, 4],
      },
      { name: 'another organization', params: () => ({ organization: 'acme' }), expected: [] },
      { name: 'risk and tag', params: () => ({ risk: 'R1', tag }), expected: [1] },
      { name: 'tag and project_id', params: () => ({ tag, project_id: projectId }), expected: [1] },
    ])('should filter by $name', async function ({ params, expected }) {
      const matching: TicketSummary[] = expected.map((index: number) => seeded[index]);

      const { status, data: body } = await listTickets(params());

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: matching.length },
          data: sortBy(matching),
        },
      });
    });

    it('should return the tickets of every user when user_id is not sent', async function () {
      const { status, data: body } = await API.listTickets({ tag }, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 3 },
          data: sortBy([seeded[1], seeded[2], otherUserTicket]),
        },
      });
    });

    it('should return only the tickets of the user in user_id', async function () {
      const { status, data: body } = await listTickets({ user_id: otherUserId });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 1 },
          data: [otherUserTicket],
        },
      });
    });

    it.each(['-created', 'created', '-modified', 'modified'] as const)(
      'should sort by %s, with ties ordered by id',
      async function (sort) {
        const { status, data: body } = await listTickets({ sort });

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: {
            metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: seeded.length },
            data: sortBy(seeded, sort),
          },
        });
      },
    );

    it.each(['-created', 'created', '-modified', 'modified'] as const)(
      'should page through sort=%s without repeating or skipping a ticket',
      async function (sort) {
        const pages: number = Math.ceil(seeded.length / PAGE_SIZE);
        const responses: AxiosResponse<any>[] = await Promise.all(
          Array.from({ length: pages }, (_page, index: number) =>
            listTickets({ sort, page: index + 1, limit: PAGE_SIZE }),
          ),
        );

        const paged: { metadata: TicketList['metadata'][]; data: TicketSummary[] } = {
          metadata: responses.map(({ data: body }) => body.metadata),
          data: responses.flatMap(({ data: body }) => body.data),
        };

        expect(paged).toEqual({
          metadata: Array.from({ length: pages }, (_page, index: number) => ({
            limit: PAGE_SIZE,
            page: index + 1,
            total: seeded.length,
          })),
          data: sortBy(seeded, sort),
        });
      },
    );

    it('should return the slice of the requested page', async function () {
      const { status, data: body } = await listTickets({ page: 2, limit: PAGE_SIZE });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: PAGE_SIZE, page: 2, total: seeded.length },
          data: sortBy(seeded).slice(PAGE_SIZE, PAGE_SIZE * 2),
        },
      });
    });

    it('should return no tickets and the same total for a page past the end', async function () {
      const page: number = seeded.length + 1;

      const { status, data: body } = await listTickets({ page, limit: PAGE_SIZE });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { metadata: { limit: PAGE_SIZE, page, total: seeded.length }, data: [] },
      });
    });

    it('should return no tickets and total 0 when nothing matches', async function () {
      const { status, data: body } = await listTickets({ user_id: uuid() });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total: 0 }, data: [] },
      });
    });

    it('should accept the maximum limit', async function () {
      const { status, data: body } = await listTickets({ limit: Common.MAX_PAGE_SIZE });

      expect({ status, metadata: body.metadata }).toEqual({
        status: HttpStatusCodes.OK,
        metadata: { limit: Common.MAX_PAGE_SIZE, page: 1, total: seeded.length },
      });
    });
  });

  describe('4xx', function () {
    it('should reject a missing x-request-id with 400', async function () {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest } = headers;

      const { status, data: body } = await API.listTickets({}, rest);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });

    // NOTE: calls the API directly, so the query string really is status=ready&status=done
    it('should reject a filter sent twice with 400', async function () {
      const params: URLSearchParams = new URLSearchParams([
        ['status', 'ready'],
        ['status', 'done'],
      ]);

      const { status, data: body } = await API.listTickets(params, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description:
            '["query/status should be string","query/status should be equal to one of the allowed values [ready,in_progress,waiting,done,cancelled,failed,rolled_back]"]',
        },
      });
    });

    // NOTE: each value breaks one swagger rule (enum, format, length or range)
    it.each([
      [
        'status',
        'open',
        '["query/status should be equal to one of the allowed values [ready,in_progress,waiting,done,cancelled,failed,rolled_back]"]',
      ],
      [
        'station',
        'qa',
        '["query/station should be equal to one of the allowed values [intake,plan,build,review,deploy]"]',
      ],
      ['risk', 'R4', '["query/risk should be equal to one of the allowed values [R0,R1,R2,R3]"]'],
      ['project_id', '__not_a_uuid__', '["query/project_id should match format \\"uuid\\""]'],
      [
        'sort',
        'title',
        '["query/sort should be equal to one of the allowed values [-created,created,-modified,modified,rank]"]',
      ],
      ['tag', '', '["query/tag should NOT be shorter than 1 characters"]'],
      ['tag', 'a'.repeat(101), '["query/tag should NOT be longer than 100 characters"]'],
      ['user_id', '', '["query/user_id should NOT be shorter than 1 characters"]'],
      ['user_id', 'a'.repeat(101), '["query/user_id should NOT be longer than 100 characters"]'],
      ['page', 0, '["query/page should be >= 1"]'],
      ['page', 10001, '["query/page should be <= 10000"]'],
      ['page', 'Infinity', '["query/page should be <= 10000"]'],
      ['limit', 0, '["query/limit should be >= 1"]'],
      ['limit', Common.MAX_PAGE_SIZE + 1, `["query/limit should be <= ${Common.MAX_PAGE_SIZE}"]`],
    ])(
      'should reject %s=%s with 400',
      async function (param: string, value: unknown, description: string) {
        const { status, data: body } = await listTickets({ [param]: value });

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });
      },
    );
  });
});

describe('GET /v1/tickets/:id', function () {
  let ticketInput: CreateTicketInput;
  let headers: Record<string, string>;

  beforeAll(function () {
    ticketInput = {
      title: 'Remove the legacy checkout flag',
      description: 'The flag has been fully rolled out since March.',
      origin: 'api',
      risk: { level: 'R1', reason: 'Copy change only' },
      repositories: ['Grey-Mother/forge'],
      dod: ['The flag is removed from the code and the config'],
    };
  });

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
  });

  describe('2xx', function () {
    it('should return the created ticket', async function () {
      const { data: ticket } = await API.createTicket(ticketInput, headers);

      const { status, data: body } = await API.getTicketById(ticket.id, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: ticket });
    });

    it('should accept the X-User-Id of an agent', async function () {
      const agentHeaders: Record<string, string> = { ...headers, [Headers.X_USER_ID]: '*' };
      const { data: ticket }: AxiosResponse<Ticket> = await API.createTicket(ticketInput, headers);
      const response: AxiosResponse<Ticket> = await API.getTicketById(ticket.id, agentHeaders);
      const { status, data: body }: AxiosResponse<Ticket> = response;

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: ticket });
    });
  });

  describe('4xx', function () {
    it('should return 404 for a ticket that does not exist', async function () {
      const ticketId: string = uuid();

      const { status, data: body } = await API.getTicketById(ticketId, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticketId}' does not exist` },
      });
    });

    it('should reject a non-uuid id with 400', async function () {
      const { status, data: body } = await API.getTicketById('__not_a_uuid__', headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });

    it('should reject a missing x-request-id with 400', async function () {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest }: Record<string, string> = headers;
      const ticketId: string = uuid();
      const { status, data: body }: AxiosResponse<any> = await API.getTicketById(ticketId, rest);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });
  });
});

describe('DELETE /v1/tickets/:id', function () {
  let ticketInput: CreateTicketInput;
  let headers: Record<string, string>;
  let ticket: Ticket;

  beforeAll(function () {
    ticketInput = {
      title: 'Remove the legacy checkout flag',
      description: 'The flag has been fully rolled out since March.',
      origin: 'api',
      repositories: ['Grey-Mother/forge'],
      dod: ['The flag is removed from the code and the config'],
    };
  });

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
  });

  describe('2xx', function () {
    it('should delete the ticket and return 204 with no body', async function () {
      const { status, data: body } = await API.deleteTicketById(ticket.id, headers);

      expect({ status, body }).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });

      const { status: getStatus, data: getBody } = await API.getTicketById(ticket.id, headers);

      expect({ status: getStatus, body: getBody }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticket.id}' does not exist` },
      });
    });

    it('should delete the gates of a ticket that has runs, and keep its runs unlinked', async function () {
      // R2: a succeeded plan opens a plan_approval gate, so the ticket has a run and a gate.
      const { data: r2 } = await API.createTicket(
        { ...ticketInput, risk: { level: 'R2' } },
        headers,
      );
      await API.reportRun(r2.id, r2.runs[0].id, { status: 'succeeded' });
      expect((await DB.listRuns(r2.id)).length).toBe(1);
      expect((await DB.listGates(r2.id)).length).toBe(1);

      const { status } = await API.deleteTicketById(r2.id, headers);

      const [record]: RunSummary[] = r2.runs;
      const row: RunRow = await DB.getRun(record.id);

      expect(status).toBe(HttpStatusCodes.NO_CONTENT);
      expect(await DB.listRuns(r2.id)).toEqual([]);
      expect(await DB.listGates(r2.id)).toEqual([]);
      expect(row).toMatchObject({
        ticket_id: null,
        ticket_key: r2.key,
        status: 'succeeded',
        finished: expect.any(Number),
      });
    });

    it('should not reuse the key number of a deleted ticket', async function () {
      const { status: deleteStatus } = await API.deleteTicketById(ticket.id, headers);
      const { status: createStatus, data: next } = await API.createTicket(ticketInput, headers);

      expect({ deleteStatus, createStatus }).toEqual({
        deleteStatus: HttpStatusCodes.NO_CONTENT,
        createStatus: HttpStatusCodes.CREATED,
      });

      const deletedNumber: number = Number(ticket.key.split('-')[1]);
      const nextNumber: number = Number(next.key.split('-')[1]);

      expect(nextNumber).toBeGreaterThan(deletedNumber);
    });

    it('should delete the ticket once when two deletes run in parallel', async function () {
      const [first, second] = await Promise.all([
        API.deleteTicketById(ticket.id, headers),
        API.deleteTicketById(ticket.id, headers),
      ]);

      const statuses: number[] = [first.status, second.status].sort();

      expect(statuses).toEqual([HttpStatusCodes.NO_CONTENT, HttpStatusCodes.NOT_FOUND]);
    });
  });

  describe('4xx', function () {
    it('should return 404 for a ticket that does not exist', async function () {
      const ticketId: string = uuid();
      const { status, data: body } = await API.deleteTicketById(ticketId, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticketId}' does not exist` },
      });
    });

    it('should return 404 when deleting a ticket a second time', async function () {
      const { status: firstStatus } = await API.deleteTicketById(ticket.id, headers);

      expect(firstStatus).toBe(HttpStatusCodes.NO_CONTENT);

      const { status, data: body } = await API.deleteTicketById(ticket.id, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${ticket.id}' does not exist` },
      });
    });

    it('should reject a non-uuid id with 400', async function () {
      const { status, data: body } = await API.deleteTicketById('__not_a_uuid__', headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["path/id should match format \\"uuid\\""]' },
      });
    });

    it('should reject a missing x-request-id with 400', async function () {
      const { [Headers.X_REQUEST_ID]: _missing, ...rest } = headers;
      const { status, data: body } = await API.deleteTicketById(ticket.id, rest);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });
  });
});
