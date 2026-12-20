import { PipelineAgent, PipelineCheck, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { Gate, PipelineTicket, Run, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { AttachArtifactInput, RunContext } from '../../src/servers/tickets/tickets.types';
import { PipelineStation, StationKey } from '../../src/servers/pipeline/pipeline.types';
import { CreateTicketInput, RunReport } from '../../src/servers/tickets/tickets.types';
import { toSystemPrompt, isString, isEmpty, fill } from '../../src/helpers/utils';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { ArtifactSummary } from '../../src/servers/artifacts/artifacts.types';
import { TicketPullRequest } from '../../src/servers/tickets/tickets.types';
import { ContextArtifact } from '../../src/servers/tickets/tickets.types';
import { RunInstructions } from '../../src/servers/tickets/tickets.types';
import { PipelineTask } from '../../src/servers/pipeline/pipeline.types';
import { randomBytes, randomUUID } from 'crypto';

// NOTE: a pipeline's config as forge computes it: the hex sha256 of its file
export function buildPipelineConfig(): string {
  const config: string = randomBytes(32).toString('hex');

  return config;
}

export function buildPipelineAgent(
  name: string,
  overrides: Partial<PipelineAgent> = {},
): PipelineAgent {
  const agent: PipelineAgent = {
    name,
    title: `The ${name}`,
    description: `What the ${name} does`,
    system_prompt: `You are the ${name}.`,
    skills: [],
    ...overrides,
  };

  return agent;
}

export function buildPipelineCheck(name: string, enabled: boolean = true): PipelineCheck {
  const check: PipelineCheck = { ...buildPipelineAgent(name), enabled };

  return check;
}

// NOTE: a resolved pipeline with the paths forge ships: R0 skips plan, plan_approval at R2-R3, code_review at R1-R3
export function buildPipeline(overrides: Partial<Pipeline> = {}): Pipeline {
  const pipeline: Pipeline = {
    version: 1,
    defaults: { max_attempts: 2, max_rounds: 2 },
    briefs: {
      work: 'You work at {station}.',
      rework: 'Fix what checks find, up to {max_rounds} rounds.',
      check: 'You are one of {check_count} checks at {station}.',
      advise: 'You advise {station}.',
      station: '# {station}\n\n{worker}\n\n{checks}\n\n{advisors}\n\n{skills}',
    },
    tasks: {
      plan: { task: 'Plan {key}: {title}', changes: 'Asked:\n{comments}' },
      build: { task: 'Build {key}', changes: 'Fix:\n{comments}' },
      review: { task: 'Review {key}', changes: 'After a fix:\n{comments}' },
      deploy: { task: 'Promote {key}.' },
    },
    stations: [
      {
        key: 'plan',
        max_rounds: 2,
        work: buildPipelineAgent('planner'),
        checks: [buildPipelineCheck('dod_scope_checker')],
        advisors: [buildPipelineCheck('cost_estimator')],
      },
      {
        key: 'build',
        max_rounds: 2,
        work: buildPipelineAgent('builder'),
        checks: [buildPipelineCheck('simplifier')],
      },
      { key: 'review', max_rounds: 1, work: buildPipelineAgent('reviewer') },
      { key: 'deploy', max_rounds: 2, work: buildPipelineAgent('promoter') },
    ],
    gates: [
      { name: 'plan_approval', title: 'Approve plan', after: 'plan' },
      { name: 'code_review', title: 'Check and merge', after: 'review' },
    ],
    risks: {
      R0: { skip: ['plan'], gates: [] },
      R1: { gates: ['code_review'] },
      R2: { gates: ['plan_approval', 'code_review'] },
      R3: { gates: ['plan_approval', 'code_review'] },
    },
    config: buildPipelineConfig(),
    ...overrides,
  };

  return pipeline;
}

// NOTE: the context forge sends for this ticket alone: its fields, pull requests and artifacts without content; a test adds what its runs bring
export function buildRunContext(ticket: Ticket, extra: Partial<RunContext> = {}): RunContext {
  const { id, key, type, priority, risk, tags, repositories }: Ticket = ticket;
  const pullRequests: TicketPullRequest[] = ticket.pull_requests.map(
    ({ merge_error: _mergeError, ...shown }) => shown,
  );

  const artifacts: ContextArtifact[] = ticket.artifacts.map(
    ({ id: artifactId, type: artifactType, name }) => ({
      id: artifactId,
      type: artifactType,
      name,
    }),
  );

  const context: RunContext = {
    ticket: {
      id,
      key,
      type,
      ...(priority && { priority }),
      ...(risk && { risk }),
      tags,
      repositories,
      ...(!isEmpty(pullRequests) && { pull_requests: pullRequests }),
      ...(!isEmpty(artifacts) && { artifacts }),
    },
    ...extra,
  };

  return context;
}

// NOTE: the layout is the service's own, pinned by its unit tests; only the ticket's values, its latest plan's content and the decisions are mirrored here
export function buildInstructions(
  pipeline: Pipeline,
  key: StationKey,
  ticket: Ticket,
  decisions: Gate[] = [],
  context: Partial<RunContext> = {},
  plan: string = '',
): RunInstructions {
  const [station]: PipelineStation[] = pipeline.stations.filter((item) => item.key === key);
  const { task, changes }: PipelineTask = pipeline.tasks[key];
  const { model }: PipelineAgent = station.work;
  const asked: boolean = !isEmpty(decisions) && isString(changes);
  const wording: string = asked ? `${task}\n\n${changes}` : task;
  const values: Record<string, string> = {
    key: ticket.key,
    title: ticket.title,
    description: ticket.description || '(none)',
    dod: ticket.dod.map((item) => `- ${item}`).join('\n') || '(none)',
    tags: ticket.tags.join(', ') || '(none)',
    type: ticket.type,
    priority: ticket.priority ?? '(none)',
    risk: ticket.risk?.level ?? 'R3',
    repositories: ticket.repositories.join('\n') || '(none)',
    plan: plan || '(none)',
    comments: decisions
      .map(
        ({ comment = '(no comment)', decided_by, decided }) =>
          `- ${comment} (${decided_by}, ${decided})`,
      )
      .join('\n'),
  };

  const instructions: RunInstructions = {
    ...(model && { model }),
    context: buildRunContext(ticket, context),
    task: fill(wording, values),
    system_prompt: toSystemPrompt(pipeline.briefs, station),
  };

  return instructions;
}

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
    pipeline: { id: randomUUID(), config: buildPipelineConfig(), version: 1 },
    user_id: randomUUID(),
    station: 'plan',
    stations: [],
    pull_requests: [],
    artifacts: [],
    auto_approve: false,
    rank: -Date.parse(now),
    cost_usd: 0,
    created: now,
    modified: now,
    ...overrides,
  };
}

// NOTE: a ticket as the orchestrator reads it inside its transaction, its runs with their times
export function buildPipelineTicket(overrides: Partial<PipelineTicket> = {}): PipelineTicket {
  const {
    stations: _stations,
    pull_requests: _pulls,
    artifacts: _artifacts,
    cost_usd: _cost,
    ...ticket
  } = buildTicket();

  const pipelineTicket: PipelineTicket = {
    ...ticket,
    stations: [],
    copy: buildPipeline(),
    ...overrides,
  };

  return pipelineTicket;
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
    created: now,
    modified: now,
    ...overrides,
  };
}

// NOTE: content no other artifact has, so a test can tell its artifacts apart
export function buildArtifactContent(): string {
  const content: string = `# Plan ${randomUUID()}\n\nRemove the checkout flag.`;

  return content;
}

// NOTE: a pull request row of a build run, open and not merged yet
export function buildPullRequest(overrides: Partial<PullRequestRow> = {}): PullRequestRow {
  const now: number = Date.now();
  const number: number = overrides.number ?? 87;

  return {
    id: randomUUID(),
    ticket_id: randomUUID(),
    run_id: randomUUID(),
    repository: 'grey-mother/forge',
    number,
    url: `https://github.com/grey-mother/forge/pull/${number}`,
    merged: null,
    merge_error: null,
    created: now,
    modified: now,
    ...overrides,
  };
}

export function buildArtifactInput(): CreateArtifactInput {
  const content: string = buildArtifactContent();
  const input: CreateArtifactInput = { type: 'plan', name: 'Plan', content };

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

// NOTE: a run report as the agent pod sends it: with `artifacts`, their ids are in its `result`
export function buildRunReport(
  status: RunReport['status'],
  artifacts?: AttachArtifactInput[],
): Record<string, unknown> {
  const report: Record<string, unknown> = { status, ...(artifacts && { result: { artifacts } }) };

  return report;
}

// NOTE: an artifact as the list, a ticket and an attach answer it: without its content
export function buildArtifactSummary({ content: _content, ...summary }: Artifact): ArtifactSummary {
  return summary;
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
