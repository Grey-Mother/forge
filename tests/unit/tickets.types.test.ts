import { Ticket, createTicketSchema, ticketSchema } from '../../src/servers/tickets/tickets.types';

const now: string = '2026-12-08T10:15:00.000Z';
const valid: Ticket = {
  id: '35c396a1-bff2-46c2-9354-3b5216996597',
  key: 'FAC-123',
  title: 'Remove the legacy checkout flag',
  description: 'The flag has been fully rolled out since March.',
  type: 'chore',
  status: 'ready',
  origin: 'ui',
  repositories: [],
  tags: [],
  dod: [],
  pipeline_id: '0b8e3a52-6f1d-4c58-8a0e-5b7c2a9d1e44',
  user_id: 'user-123',
  station: 'plan',
  stations: [],
  auto_approve: false,
  config_version: null,
  created: now,
  modified: now,
};

describe('ticketSchema', function () {
  it('should accept a ticket with only the required fields', function () {
    expect(ticketSchema.parse(valid)).toEqual(valid);
  });

  it('should accept a ticket with every field', function () {
    const full: Ticket = {
      ...valid,
      risk: { level: 'R1', reason: 'Copy change only' },
      priority: 'medium',
      project_id: '7f0c1c1e-2a55-4f0b-9a35-1d2f6f0f4a10',
      stations: [
        {
          id: '5d0f7a3c-91b2-4e6a-b8c4-2f1e9a7d6c30',
          name: 'build',
          status: 'done',
          attempt: 1,
        },
      ],
      config_version: 3,
    };

    expect(ticketSchema.parse(full)).toEqual(full);
  });

  it.each([
    ['an empty title', { ...valid, title: '' }],
    ['a title longer than 300 characters', { ...valid, title: 'a'.repeat(301) }],
    ['a lowercase key', { ...valid, key: 'fac-123' }],
    ['a key without a number', { ...valid, key: 'FAC-' }],
    ['an unknown status', { ...valid, status: 'draft' }],
    ['an unknown risk level', { ...valid, risk: { level: 'R4' } }],
    ['an unknown origin', { ...valid, origin: 'email' }],
    ['an epoch timestamp', { ...valid, created: 1716206400000 }],
    ['an unknown field', { ...valid, revision: 1 }],
    ['an unknown station', { ...valid, station: 'verify' }],
    ['a station record without a status', { ...valid, stations: [{ name: 'build' }] }],
  ])('should reject %s', function (_label, input) {
    expect(ticketSchema.safeParse(input).success).toBe(false);
  });
});

describe('createTicketSchema', function () {
  it('should accept a title alone', function () {
    const input = { title: valid.title };

    expect(createTicketSchema.parse(input)).toEqual(input);
  });

  it.each([
    ['a missing title', {}],
    ['a read-only field', { title: valid.title, pipeline_id: valid.pipeline_id }],
  ])('should reject %s', function (_label, input) {
    expect(createTicketSchema.safeParse(input).success).toBe(false);
  });
});
