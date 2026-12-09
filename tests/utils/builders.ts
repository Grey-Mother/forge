import { StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { randomUUID } from 'crypto';

export function buildTicket(overrides: Partial<Ticket> = {}): Ticket {
  const now: string = new Date().toISOString();

  return {
    id: randomUUID(),
    key: 'GM-123',
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    type: 'chore',
    status: 'in_progress',
    origin: 'api',
    repositories: ['Grey-Mother/forge'],
    tags: [],
    dod: ['The flag is removed from the code and the config'],
    pipeline_id: randomUUID(),
    user_id: 'user-123',
    station: 'plan',
    stations: [],
    auto_approve: false,
    config_version: 1,
    created: now,
    modified: now,
    ...overrides,
  };
}

export function buildRun(overrides: Partial<StationRecord> = {}): StationRecord {
  return { id: randomUUID(), name: 'plan', status: 'requested', attempt: 1, ...overrides };
}
