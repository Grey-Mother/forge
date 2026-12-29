import { StationRequested, stationRequestedSchema } from '../../src/servers/tickets/tickets.types';
import { Ticket, createTicketSchema, ticketSchema } from '../../src/servers/tickets/tickets.types';
import { buildPipelineConfig } from '../utils/builders';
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
  organization: 'grey-mother',
  repositories: [],
  tags: [],
  dod: [],
  pipeline: { id: randomUUID(), config: buildPipelineConfig(), version: 1 },
  user_id: 'user-123',
  station: 'plan',
  runs: [],
  gates: [],
  pull_requests: [],
  artifacts: [],
  waits_for: [],
  waited_for_by: [],
  auto_approve: false,
  rank: -1797256500000,
  cost_usd: 0,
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
      runs: [
        {
          id: randomUUID(),
          station: 'build',
          status: 'succeeded',
          attempt: 1,
          created: now,
        },
      ],
      artifacts: [
        {
          id: randomUUID(),
          type: 'plan',
          name: 'Plan',
          user_id: 'user-123',
          created: now,
          modified: now,
        },
      ],
      pipeline: { id: randomUUID(), config: buildPipelineConfig(), version: 1 },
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
    ['a run without a status', { ...valid, runs: [{ station: 'build' }] }],
    ['an artifact without a url', { ...valid, artifacts: [{ id: randomUUID(), type: 'plan' }] }],
    [
      'a run with an unknown status',
      { ...valid, runs: [{ id: randomUUID(), station: 'build', status: 'done', attempt: 1 }] },
    ],
  ])('should reject %s', function (_label, input) {
    expect(ticketSchema.safeParse(input).success).toBe(false);
  });
});

describe('createTicketSchema', function () {
  const input = {
    title: valid.title,
    description: valid.description,
    origin: valid.origin,
    dod: ['The flag is removed'],
  };

  it('should accept the required fields alone', function () {
    expect(createTicketSchema.parse(input)).toEqual(input);
  });

  it.each([
    ['a missing title', { ...input, title: undefined }],
    ['a missing description', { ...input, description: undefined }],
    ['a missing origin', { ...input, origin: undefined }],
    ['a missing dod', { ...input, dod: undefined }],
    ['a read-only field', { ...input, pipeline: valid.pipeline }],
    ['a user_id', { ...input, user_id: valid.user_id }],
  ])('should reject %s', function (_label, input) {
    expect(createTicketSchema.safeParse(input).success).toBe(false);
  });
});

describe('stationRequestedSchema', function () {
  const event: StationRequested = {
    run_id: randomUUID(),
    ticket_id: valid.id,
    ticket_key: valid.key,
    station: 'build',
    agent_type: 'code',
    attempt: 1,
    repositories: ['Grey-Mother/forge', 'owner/repo.js'],
    organization: 'grey-mother',
  };

  it('should accept a valid event', function () {
    expect(stationRequestedSchema.parse(event)).toEqual(event);
  });

  it('should accept an event without repositories', function () {
    const withoutRepositories: StationRequested = { ...event, repositories: [] };

    expect(stationRequestedSchema.parse(withoutRepositories)).toEqual(withoutRepositories);
  });

  it('should accept an event with the codes of its run', function () {
    const code: string = 'a1'.repeat(32);
    const withCodes: StationRequested = { ...event, run_code: code, mcp_code: code };

    expect(stationRequestedSchema.parse(withCodes)).toEqual(withCodes);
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
    ['a ticket_id that is not a UUID', { ...event, ticket_id: 'GM-1' }],
    ['an unknown agent_type', { ...event, agent_type: 'deploy' }],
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
    ['an mcp_code that is not a text', { ...event, mcp_code: 1 }],
  ])('should reject %s', function (_label, input) {
    expect(stationRequestedSchema.safeParse(input).success).toBe(false);
  });
});
