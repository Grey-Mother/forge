import {
  ListTicketsQuery,
  StationRequested,
  Ticket,
  createTicketSchema,
  listTicketsQuerySchema,
  stationRequestedSchema,
  ticketSchema,
} from '../../src/servers/tickets/tickets.types';
import { Common } from '../../src/helpers/constants';
import { randomUUID } from 'crypto';

const now: string = '2026-12-08T10:15:00.000Z';
const valid: Ticket = {
  id: randomUUID(),
  key: 'FAC-123',
  title: 'Remove the legacy checkout flag',
  description: 'The flag has been fully rolled out since March.',
  type: 'chore',
  status: 'ready',
  origin: 'ui',
  repositories: [],
  tags: [],
  dod: [],
  pipeline_id: randomUUID(),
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
      project_id: randomUUID(),
      stations: [
        {
          id: randomUUID(),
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
  const input = {
    title: valid.title,
    description: valid.description,
    origin: valid.origin,
    repositories: ['Grey-Mother/forge'],
    dod: ['The flag is removed'],
  };

  it('should accept the required fields alone', function () {
    expect(createTicketSchema.parse(input)).toEqual(input);
  });

  it.each([
    ['a missing title', { ...input, title: undefined }],
    ['a missing description', { ...input, description: undefined }],
    ['a missing origin', { ...input, origin: undefined }],
    ['missing repositories', { ...input, repositories: undefined }],
    ['a missing dod', { ...input, dod: undefined }],
    ['a read-only field', { ...input, pipeline_id: valid.pipeline_id }],
    ['a user_id', { ...input, user_id: valid.user_id }],
  ])('should reject %s', function (_label, input) {
    expect(createTicketSchema.safeParse(input).success).toBe(false);
  });
});

describe('stationRequestedSchema', function () {
  const event: StationRequested = {
    run_id: randomUUID(),
    ticket_key: valid.key,
    station: 'build',
    attempt: 1,
    repositories: ['Grey-Mother/forge', 'owner/repo.js'],
  };

  it('should accept a valid event', function () {
    expect(stationRequestedSchema.parse(event)).toEqual(event);
  });

  it('should accept an event without repositories', function () {
    const withoutRepositories: StationRequested = { ...event, repositories: [] };

    expect(stationRequestedSchema.parse(withoutRepositories)).toEqual(withoutRepositories);
  });

  it.each(['plan', 'build', 'review', 'deploy'])(
    'should accept the %s station',
    function (station) {
      expect(stationRequestedSchema.safeParse({ ...event, station }).success).toBe(true);
    },
  );

  it.each(Object.keys(event))('should reject an event without %s', function (field) {
    const input = Object.fromEntries(Object.entries(event).filter(([key]) => key !== field));

    expect(stationRequestedSchema.safeParse(input).success).toBe(false);
  });

  it.each([
    ['a run_id that is not a UUID', { ...event, run_id: 'run-1' }],
    ['a numeric ticket_key', { ...event, ticket_key: 123 }],
    ['a numeric repository', { ...event, repositories: [123] }],
    ['an unknown station', { ...event, station: 'verify' }],
    ['the intake station', { ...event, station: 'intake' }],
    ['attempt 0', { ...event, attempt: 0 }],
    ['a negative attempt', { ...event, attempt: -1 }],
    ['a fractional attempt', { ...event, attempt: 1.5 }],
    ['a string attempt', { ...event, attempt: '1' }],
    ['repositories that is not a list', { ...event, repositories: 'ludeo/forge' }],
    ['an unknown field', { ...event, revision: 1 }],
  ])('should reject %s', function (_label, input) {
    expect(stationRequestedSchema.safeParse(input).success).toBe(false);
  });
});

describe('listTicketsQuerySchema', function () {
  it('should read page and limit as numbers, whether the validator coerced them or not', function () {
    const expected: ListTicketsQuery = { status: 'ready', sort: '-modified', page: 2, limit: 10 };

    expect(listTicketsQuerySchema.parse({ ...expected, page: '2', limit: '10' })).toEqual(expected);
    expect(listTicketsQuerySchema.parse(expected)).toEqual(expected);
  });

  it('should default to the first page, the default page size and newest first', function () {
    const expected: ListTicketsQuery = {
      sort: '-created',
      page: 1,
      limit: Common.DEFAULT_PAGE_SIZE,
    };

    expect(listTicketsQuerySchema.parse({})).toEqual(expected);
  });
});
