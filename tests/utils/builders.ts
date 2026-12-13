import { Gate, PipelineTicket, Run, Ticket } from '../../src/servers/tickets/tickets.types';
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
    user_id: randomUUID(),
    station: 'plan',
    stations: [],
    gate: null,
    auto_approve: false,
    config_version: 1,
    created: now,
    modified: now,
    ...overrides,
  };
}

// NOTE: a ticket as the orchestrator reads it inside its transaction, its runs with their times
export function buildPipelineTicket(overrides: Partial<PipelineTicket> = {}): PipelineTicket {
  const { stations: _stations, artifacts: _artifacts, ...ticket } = buildTicket();

  return { ...ticket, stations: [], ...overrides };
}

export function buildRun(overrides: Partial<Run> = {}): Run {
  const now: number = Date.now();

  return {
    id: randomUUID(),
    name: 'plan',
    status: 'requested',
    attempt: 1,
    created: now,
    modified: now,
    ...overrides,
  };
}

// NOTE: an open gate, as the model answers it
export function buildGate(overrides: Partial<Gate> = {}): Gate {
  const now: string = new Date().toISOString();

  return {
    id: randomUUID(),
    ticket_id: randomUUID(),
    kind: 'plan_approval',
    status: 'open',
    decided_by: null,
    decided: null,
    comment: null,
    created: now,
    modified: now,
    ...overrides,
  };
}

// NOTE: a url no other artifact has, since artifact urls are unique
export function buildArtifactUrl(): string {
  const url: string = `https://docs.example.com/plans/${randomUUID()}`;

  return url;
}

export function buildArtifactInput(): CreateArtifactInput {
  const url: string = buildArtifactUrl();
  const input: CreateArtifactInput = { type: 'plan', name: 'Plan', url };

  return input;
}

export function buildTicketInput(): CreateTicketInput {
  const input: CreateTicketInput = {
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    origin: 'api',
    repositories: ['Grey-Mother/forge'],
    dod: ['The flag is removed from the code and the config'],
  };

  return input;
}
