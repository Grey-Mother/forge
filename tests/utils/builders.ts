import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { CreateTicketInput, RunReport } from '../../src/servers/tickets/tickets.types';
import { PipelineTicket, Run, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifacts } from '../../src/helpers/constants';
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
    artifacts: [],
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

// NOTE: a run report as the agent pod sends it: with `artifacts`, they are in its `result`
export function buildRunReport(
  status: RunReport['status'],
  artifacts?: CreateArtifactInput[],
): Record<string, unknown> {
  const report: Record<string, unknown> = { status, ...(artifacts && { result: { artifacts } }) };

  return report;
}

// NOTE: what a test expects of an artifact a run report created: the agent owns it, forge sets the rest
export function buildAgentArtifact(item: CreateArtifactInput): Artifact {
  const artifact: Artifact = {
    id: expect.any(String),
    ...item,
    user_id: Artifacts.AGENT_USER_ID,
    created: expect.any(String),
    modified: expect.any(String),
  };

  return artifact;
}

// NOTE: an artifact as forge stores it, for a test that needs no database
export function buildArtifact(item: CreateArtifactInput): Artifact {
  const now: string = new Date().toISOString();
  const artifact: Artifact = {
    id: randomUUID(),
    ...item,
    user_id: randomUUID(),
    created: now,
    modified: now,
  };

  return artifact;
}
