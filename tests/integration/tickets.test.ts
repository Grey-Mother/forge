import { stations, tickets } from '../../src/integrations/postgres/postgres.definitions';
import { CreateTicketInput, Ticket } from '../../src/servers/tickets/tickets.types';
import { TicketRow } from '../../src/integrations/postgres/postgres.types';
import { drizzle, NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import { eq, sql } from 'drizzle-orm';
import API from '../utils/api';
import { Pool } from 'pg';

const { DATABASE_URL, TICKET_KEY_PREFIX } = process.env;
const UUID_PATTERN: RegExp = /^[0-9a-f-]{36}$/;
const KEY_PATTERN: RegExp = new RegExp(`^${TICKET_KEY_PREFIX}-\\d+$`);
const pool: Pool = new Pool({ connectionString: DATABASE_URL });
const db: NodePgDatabase = drizzle(pool);

afterAll(async function () {
  await pool.end();
});

describe('POST /v1/tickets', function () {
  const ticketInput: CreateTicketInput = {
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    repositories: ['EdgeGamingGG/ludeo-campaign'],
    dod: ['The flag is removed from the code and the config'],
  };

  let headers: Record<string, string>;
  let ticketCount: number;
  let userId: string;

  beforeEach(async function () {
    userId = uuid();
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: userId };
    ticketCount = await db.$count(tickets);
  });

  describe('2xx', function () {
    it('should create a ticket with only the required fields and return 201', async function () {
      const { status, data: body } = await API.createTicket(ticketInput, headers);

      const expected: Ticket = {
        ...ticketInput,
        id: expect.stringMatching(UUID_PATTERN),
        key: expect.stringMatching(KEY_PATTERN),
        type: 'triage',
        status: 'ready',
        origin: 'api',
        tags: [],
        pipeline_id: expect.stringMatching(UUID_PATTERN),
        user_id: userId,
        station: 'intake',
        stations: [],
        auto_approve: false,
        config_version: null,
        created: body.modified,
        modified: new Date(body.created).toISOString(),
      };

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
      expect(await db.$count(tickets)).toBe(ticketCount + 1);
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
    it.each([
      {
        name: 'a body without the required fields',
        request: {},
        description: `["body should have required property 'title'","body should have required property 'description'","body should have required property 'repositories'","body should have required property 'dod'"]`,
      },
      {
        name: 'an empty title',
        request: { ...ticketInput, title: '' },
        description: '["body/title should NOT be shorter than 1 characters"]',
      },
      {
        name: 'a title longer than 300 characters',
        request: { ...ticketInput, title: 'a'.repeat(301) },
        description: '["body/title should NOT be longer than 300 characters"]',
      },
      {
        name: 'a title that is not a string',
        request: { ...ticketInput, title: 1 },
        description: '["body/title should be string"]',
      },
      {
        name: 'a missing description',
        request: { ...ticketInput, description: undefined },
        description: `["body should have required property 'description'"]`,
      },
      {
        name: 'an empty description',
        request: { ...ticketInput, description: '' },
        description: '["body/description should NOT be shorter than 1 characters"]',
      },
      {
        name: 'missing repositories',
        request: { ...ticketInput, repositories: undefined },
        description: `["body should have required property 'repositories'"]`,
      },
      {
        name: 'empty repositories',
        request: { ...ticketInput, repositories: [] },
        description: '["body/repositories should NOT have fewer than 1 items"]',
      },
      {
        name: 'a missing dod',
        request: { ...ticketInput, dod: undefined },
        description: `["body should have required property 'dod'"]`,
      },
      {
        name: 'an empty dod',
        request: { ...ticketInput, dod: [] },
        description: '["body/dod should NOT have fewer than 1 items"]',
      },
      {
        name: 'an unknown type',
        request: { ...ticketInput, type: 'epic' },
        description:
          '["body/type should be equal to one of the allowed values [feature,bug,chore,triage]"]',
      },
      {
        name: 'an unknown risk level',
        request: { ...ticketInput, risk: { level: 'R4' } },
        description:
          '["body/risk.level should be equal to one of the allowed values [R0,R1,R2,R3]"]',
      },
      {
        name: 'a read-only field',
        request: { ...ticketInput, pipeline_id: uuid() },
        description: `["body should NOT have additional properties 'pipeline_id'"]`,
      },
      {
        name: 'a user_id in the body',
        request: { ...ticketInput, user_id: uuid() },
        description: `["body should NOT have additional properties 'user_id'"]`,
      },
    ])('should reject $name with 400 and save nothing', async function ({ request, description }) {
      const { status, data: body } = await API.createTicket(request, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
      expect(await db.$count(tickets)).toBe(ticketCount);
    });

    it.each([Headers.X_REQUEST_ID, Headers.X_USER_ID])(
      'should reject a missing %s with 400 and save nothing',
      async function (header) {
        const { [header]: _missing, ...rest } = headers;

        const { status, data: body } = await API.createTicket(ticketInput, rest);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description: `["headers should have required property '${header}'"]` },
        });
        expect(await db.$count(tickets)).toBe(ticketCount);
      },
    );
  });

  describe('5xx', function () {
    it('should save nothing when the insert fails after taking a key number', async function () {
      const { data: created } = await API.createTicket(ticketInput, headers);
      const taken: number = Number(created.key.split('-')[1]);

      // NOTE: hands the same number out again, so the next insert breaks the unique key
      await db.execute(sql`select setval('tickets_key_seq', ${taken}, false)`);

      const { status, data: body } = await API.createTicket(ticketInput, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.INTERNAL_SERVER_ERROR,
        body: { description: 'Internal Server Error' },
      });
      expect(await db.$count(tickets)).toBe(ticketCount + 1);
    });
  });
});

describe('GET /v1/tickets/:id', function () {
  const ticketInput: CreateTicketInput = {
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    risk: { level: 'R1', reason: 'Copy change only' },
    repositories: ['EdgeGamingGG/ludeo-campaign'],
    dod: ['The flag is removed from the code and the config'],
  };

  let headers: Record<string, string>;
  let ticket: Ticket;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticket = (await API.createTicket(ticketInput, headers)).data;
  });

  describe('2xx', function () {
    it('should return the created ticket', async function () {
      const { status, data: body } = await API.getTicketById(ticket.id, headers);
      const [row]: TicketRow[] = await db.select().from(tickets).where(eq(tickets.id, ticket.id));

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: ticket });
      expect({
        risk: { level: row.risk_level, reason: row.risk_reason },
        created: new Date(row.created).toISOString(),
        modified: new Date(row.modified).toISOString(),
      }).toEqual({ risk: body.risk, created: body.created, modified: body.modified });
    });

    it('should return the ticket with its station records', async function () {
      const now: number = Date.now();
      const stationRecords: Ticket['stations'] = [
        { id: uuid(), name: 'plan', status: 'done', attempt: 1 },
        { id: uuid(), name: 'build', status: 'running', attempt: 1 },
      ];

      await db.insert(stations).values(
        stationRecords.map((record, index) => ({
          ...record,
          ticket_id: ticket.id,
          created: now + index,
          modified: now + index,
        })),
      );

      const { status, data: body } = await API.getTicketById(ticket.id, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...ticket, stations: stationRecords },
      });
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

    it('should reject a missing X-Request-Id with 400', async function () {
      const { status, data: body } = await API.getTicketById(uuid());

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["headers should have required property 'x-request-id'"]` },
      });
    });
  });
});
