import { CreateTicketInput } from '../../src/servers/tickets/tickets.types';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import API from '../utils/api';

describe('POST /v1/tickets', function () {
  const ticketInput: CreateTicketInput = { title: 'Remove the legacy checkout flag' };

  let headers: Record<string, string>;

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid() };
  });

  describe('2xx', function () {
    it.todo('should create a ticket with only the required fields and return 201');
    it.todo('should create a ticket with every field and return 201');
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'a body without the required fields',
        request: {},
        description: `["body should have required property 'title'"]`,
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
    ])('should reject $name with 400', async function ({ request, description }) {
      const { status, data: body } = await API.createTicket(request, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });

    it('should reject a missing X-Request-Id with 400', async function () {
      const { status, data: body } = await API.createTicket(ticketInput);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `["headers should have required property 'x-request-id'"]` },
      });
    });
  });

  describe('5xx', function () {
    it('should answer 501 for a valid ticket until create is implemented', async function () {
      const { status, data: body } = await API.createTicket(ticketInput, headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_IMPLEMENTED,
        body: { description: 'Internal Server Error' },
      });
    });
  });
});

describe('GET /v1/tickets/:id', function () {
  let headers: Record<string, string>;

  beforeEach(function () {
    headers = { [Headers.X_REQUEST_ID]: uuid() };
  });

  describe('2xx', function () {
    it.todo('should return the created ticket');
  });

  describe('4xx', function () {
    it.todo('should return 404 for a ticket that does not exist');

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

  describe('5xx', function () {
    it('should answer 501 for a valid id until get is implemented', async function () {
      const { status, data: body } = await API.getTicketById(uuid(), headers);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_IMPLEMENTED,
        body: { description: 'Internal Server Error' },
      });
    });
  });
});
