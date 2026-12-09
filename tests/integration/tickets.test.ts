import {
  CreateTicketInput,
  StationRequested,
  Ticket,
} from '../../src/servers/tickets/tickets.types';
import listener from '../utils/kafka';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import API from '../utils/api';
import DB from '../utils/db';

afterAll(async function () {
  await DB.close();
});

describe('POST /v1/tickets', function () {
  const UUID_PATTERN: RegExp = /^[0-9a-f-]{36}$/;
  const KEY_PATTERN: RegExp = new RegExp(`^${process.env.TICKET_KEY_PREFIX}-\\d+$`);

  let ticketInput: CreateTicketInput;
  let headers: Record<string, string>;
  let userId: string;

  beforeAll(async function () {
    ticketInput = {
      title: 'Remove the legacy checkout flag',
      description: 'The flag has been fully rolled out since March.',
      origin: 'api',
      repositories: ['Grey-Mother/forge'],
      dod: ['The flag is removed from the code and the config'],
    };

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
        tags: [],
        pipeline_id: expect.stringMatching(UUID_PATTERN),
        user_id: userId,
        station: 'plan',
        stations: [
          {
            id: expect.stringMatching(UUID_PATTERN),
            name: 'plan',
            status: 'requested',
            attempt: 1,
          },
        ],
        auto_approve: false,
        config_version: 1,
        created: expect.any(String),
        modified: expect.any(String),
      };

      expect({ status, body }).toEqual({ status: HttpStatusCodes.CREATED, body: expected });

      const events: StationRequested[] = await listener.waitFor(body.id, 1);
      const expectedEvent: StationRequested = {
        run_id: body.stations[0].id,
        ticket_id: body.id,
        ticket_key: body.key,
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: ticketInput.repositories,
      };

      expect(events).toEqual([expectedEvent]);
    });

    it('should start an R0 ticket at build and return 201', async function () {
      const input: CreateTicketInput = { ...ticketInput, risk: { level: 'R0' } };

      const { status, data: body } = await API.createTicket(input, headers);

      expect({ status, body }).toMatchObject({
        status: HttpStatusCodes.CREATED,
        body: {
          status: 'in_progress',
          station: 'build',
          stations: [{ name: 'build', status: 'requested', attempt: 1 }],
        },
      });
      await expect(listener.waitFor(body.id, 1)).resolves.toMatchObject([
        { run_id: body.stations[0].id, station: 'build', agent_type: 'code' },
      ]);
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
          description: `["body should have required property 'title'","body should have required property 'description'","body should have required property 'origin'","body should have required property 'repositories'","body should have required property 'dod'"]`,
        },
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
        name: 'missing repositories',
        change: { repositories: undefined },
        description: `["body should have required property 'repositories'"]`,
      },
      {
        name: 'empty repositories',
        change: { repositories: [] },
        description: '["body/repositories should NOT have fewer than 1 items"]',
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
        name: 'a read-only field',
        change: { pipeline_id: uuid() },
        description: `["body should NOT have additional properties 'pipeline_id'"]`,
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

    it.each([Headers.X_REQUEST_ID, Headers.X_USER_ID])(
      'should reject a missing %s with 400',
      async function (header) {
        const { [header]: _missing, ...rest } = headers;

        const { status, data: body } = await API.createTicket(ticketInput, rest);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description: `["headers should have required property '${header}'"]` },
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

    it('should delete the station and gate rows of a ticket that has runs', async function () {
      // R2: a succeeded plan opens a plan_approval gate, so the ticket has a run and a gate.
      const { data: r2 } = await API.createTicket(
        { ...ticketInput, risk: { level: 'R2' } },
        headers,
      );
      await API.reportRun(r2.id, r2.stations[0].id, { status: 'succeeded' });
      expect((await DB.listRuns(r2.id)).length).toBe(1);
      expect((await DB.listGates(r2.id)).length).toBe(1);

      const { status } = await API.deleteTicketById(r2.id, headers);

      expect(status).toBe(HttpStatusCodes.NO_CONTENT);
      expect(await DB.listRuns(r2.id)).toEqual([]);
      expect(await DB.listGates(r2.id)).toEqual([]);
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

    it.each([Headers.X_REQUEST_ID, Headers.X_USER_ID])(
      'should reject a missing %s with 400',
      async function (header) {
        const { [header]: _missing, ...rest } = headers;
        const { status, data: body } = await API.deleteTicketById(ticket.id, rest);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description: `["headers should have required property '${header}'"]` },
        });
      },
    );
  });
});
