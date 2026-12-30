import { PipelineAgent, PipelineCheck, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { ArtifactSummary, ImageMimeType } from '../../src/servers/artifacts/artifacts.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { PipelineStation, StationKey } from '../../src/servers/pipeline/pipeline.types';
import { CreateMcpServerInput } from '../../src/servers/mcp-servers/mcp-servers.types';
import { toSystemPrompt, isString, isEmpty, fill } from '../../src/helpers/utils';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { PipelineTask } from '../../src/servers/pipeline/pipeline.types';
import type { GitHubApps } from '../../src/integrations/github/github.apps';
import * as Types from '../../src/servers/tickets/tickets.types';
import { randomBytes, randomUUID } from 'crypto';

// NOTE: the organization of the tickets the builders make, and the default one of buildGitHubApps
export const ORGANIZATION: string = 'grey-mother';

// NOTE: forge's GitHub Apps for a test that calls GitHub for nothing; the first organization is the default
export function buildGitHubApps(organizations: string[] = [ORGANIZATION]): GitHubApps {
  const [defaultOrganization]: string[] = organizations;
  const apps: Pick<
    GitHubApps,
    'defaultOrganization' | 'has' | 'describe' | 'list' | 'webhookSecrets'
  > = {
    defaultOrganization,
    has: (organization: string): boolean => organizations.includes(organization.toLowerCase()),
    describe: (): string => organizations.join(', '),
    list: () =>
      organizations.map((login) => ({
        login,
        name: login === ORGANIZATION ? 'Grey-Mother' : login,
        default: login === defaultOrganization,
      })),
    webhookSecrets: () => [],
  };

  return apps as GitHubApps;
}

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

// NOTE: a resolved pipeline with the paths forge ships: R0 skips plan, plan_approval at R2-R3, ui_check and code_review at R1-R3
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
      build: {
        task: 'Build {key}',
        changes: 'Fix:\n{comments}',
        ui_changes: 'Look:\n{comments}',
        conflicts: 'Merge:\n{conflicts}',
        failed_checks: 'Red:\n{failed_checks}',
      },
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
      { name: 'ui_check', title: 'Check the UI', after: 'build' },
      { name: 'code_review', title: 'Check and merge', after: 'review' },
    ],
    risks: {
      R0: { gates: [] },
      R1: { gates: ['ui_check', 'code_review'] },
      R2: { gates: ['plan_approval', 'ui_check', 'code_review'] },
      R3: { gates: ['plan_approval', 'ui_check', 'code_review'] },
    },
    config: buildPipelineConfig(),
    ...overrides,
  };

  return pipeline;
}

// NOTE: the context forge sends for this ticket alone: its fields, pull requests and artifacts without content
export function buildRunContext(ticket: Types.Ticket): Types.RunContext {
  const { id, key, type, priority, risk, tags, repositories, organization }: Types.Ticket = ticket;
  const pullRequests: Types.TicketPullRequest[] = ticket.pull_requests.map(
    ({ merge_error: _mergeError, checks: _checks, ...shown }) => shown,
  );

  const artifacts: Types.ContextArtifact[] = ticket.artifacts.map(
    ({ id: artifactId, type: artifactType, name }) => ({
      id: artifactId,
      type: artifactType,
      name,
    }),
  );

  const context: Types.RunContext = {
    ticket: {
      id,
      key,
      organization,
      type,
      ...(priority && { priority }),
      ...(risk && { risk }),
      tags,
      repositories,
      ...(!isEmpty(pullRequests) && { pull_requests: pullRequests }),
      ...(!isEmpty(artifacts) && { artifacts }),
    },
  };

  return context;
}

// NOTE: the checks and advisors a run of this station has on, with what each runs on
export function buildSubagents({
  checks = [],
  advisors = [],
}: PipelineStation): Types.RunSubagent[] {
  const subagents: Types.RunSubagent[] = [...checks, ...advisors]
    .filter(({ enabled }) => enabled)
    .map(({ name, model, effort }) => ({
      name,
      ...(model && { model }),
      ...(effort && { effort }),
    }));

  return subagents;
}

// NOTE: the layout is the service's own, pinned by its unit tests; only the ticket's values, its latest plan's content and the decisions are mirrored here
export function buildInstructions(
  pipeline: Pipeline,
  key: StationKey,
  ticket: Types.Ticket,
  decisions: Types.Gate[] = [],
  plan: string = '',
): Types.RunInstructions {
  const [station]: PipelineStation[] = pipeline.stations.filter((item) => item.key === key);
  const { task, changes }: PipelineTask = pipeline.tasks[key];
  const { model, effort }: PipelineAgent = station.work;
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
      .map(({ comment = '(no comment)', decided }) => `- ${comment} (${decided})`)
      .join('\n'),
  };

  const instructions: Types.RunInstructions = {
    ...(model && { model }),
    ...(effort && { effort }),
    context: buildRunContext(ticket),
    task: fill(wording, values),
    system_prompt: toSystemPrompt(pipeline.briefs, station),
    subagents: buildSubagents(station),
  };

  return instructions;
}

export function buildTicket(overrides: Partial<Types.Ticket> = {}): Types.Ticket {
  const now: string = new Date().toISOString();

  return {
    id: randomUUID(),
    key: 'GM-123',
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    type: 'chore',
    status: 'in_progress',
    origin: 'api',
    organization: ORGANIZATION,
    repositories: ['Grey-Mother/forge'],
    tags: [],
    dod: ['The flag is removed from the code and the config'],
    pipeline: { id: randomUUID(), config: buildPipelineConfig(), version: 1 },
    user_id: randomUUID(),
    station: 'plan',
    runs: [],
    gates: [],
    pull_requests: [],
    artifacts: [],
    waits_for: [],
    waited_for_by: [],
    auto_approve: false,
    rank: -Date.parse(now),
    cost_usd: 0,
    created: now,
    modified: now,
    ...overrides,
  };
}

// NOTE: a ticket another one waits for, as the ticket shows it
export function buildLinkedTicket(overrides: Partial<Types.LinkedTicket> = {}): Types.LinkedTicket {
  const linked: Types.LinkedTicket = {
    id: randomUUID(),
    key: 'GM-6',
    title: 'Add the new checkout',
    station: 'intake',
    status: 'ready',
    ...overrides,
  };

  return linked;
}

// NOTE: a ticket as the orchestrator reads it inside its transaction, its runs with their times
export function buildPipelineTicket(
  overrides: Partial<Types.PipelineTicket> = {},
): Types.PipelineTicket {
  const {
    runs: _runs,
    gates: _gates,
    pull_requests: _pulls,
    artifacts: _artifacts,
    waits_for: _waitsFor,
    waited_for_by: _waitedForBy,
    cost_usd: _cost,
    ...ticket
  } = buildTicket();

  const pipelineTicket: Types.PipelineTicket = {
    ...ticket,
    runs: [],
    copy: buildPipeline(),
    checks_rounds: 0,
    ...overrides,
  };

  return pipelineTicket;
}

// NOTE: a run as its ticket lists it
export function buildRunSummary(overrides: Partial<Types.RunSummary> = {}): Types.RunSummary {
  const run: Types.RunSummary = {
    id: randomUUID(),
    station: 'plan',
    status: 'requested',
    attempt: 1,
    created: new Date().toISOString(),
    ...overrides,
  };

  return run;
}

export function buildRun(overrides: Partial<Types.Run> = {}): Types.Run {
  const now: number = Date.now();

  return {
    id: randomUUID(),
    station: 'plan',
    status: 'requested',
    attempt: 1,
    created: now,
    modified: now,
    ...overrides,
  };
}

// NOTE: an open gate, as the model answers it
export function buildGate(overrides: Partial<Types.Gate> = {}): Types.Gate {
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

// NOTE: a comment as the database has it: not sent, on one line of a plan
export function buildPlanComment(
  overrides: Partial<Types.StoredPlanComment> = {},
): Types.StoredPlanComment {
  const now: string = new Date().toISOString();
  const comment: Types.StoredPlanComment = {
    id: randomUUID(),
    ticket_id: randomUUID(),
    artifact_id: randomUUID(),
    version: now,
    start_line: 1,
    end_line: 1,
    quote: '# Plan',
    body: 'Say why',
    user_id: 'ana@example.com',
    created: now,
    modified: now,
    ...overrides,
  };

  return comment;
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
    checks_status: 'passed',
    failed_checks: null,
    approved_sha: null,
    conflicts_with: null,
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

// NOTE: a whole image of one pixel in each format forge takes, in base64
export const IMAGE_DATA: Record<ImageMimeType, string> = {
  'image/png':
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'image/jpeg':
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'image/webp': 'UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA',
};

export function buildImageContent(mimeType: ImageMimeType = 'image/png'): string {
  const content: string = `data:${mimeType};base64,${IMAGE_DATA[mimeType]}`;

  return content;
}

const IMAGE_FORMAT_MESSAGE: string =
  'An image must be a PNG, JPEG or WebP as a base64 data URL, such as data:image/png;base64,...';

// NOTE: what forge refuses as the content of an image, on create and on edit, each with its message
export const REFUSED_CONTENTS: { name: string; content: string; message: string }[] = [
  {
    name: 'an SVG',
    content: 'data:image/svg+xml;base64,PHN2Zy8+',
    message: IMAGE_FORMAT_MESSAGE,
  },
  {
    name: 'a GIF',
    content: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=',
    message: IMAGE_FORMAT_MESSAGE,
  },
  {
    name: 'a web address',
    content: 'https://images.example.com/board.png',
    message: IMAGE_FORMAT_MESSAGE,
  },
  { name: 'plain text', content: 'The board', message: IMAGE_FORMAT_MESSAGE },
  {
    name: 'a data URL that is not base64',
    content: 'data:image/png,%89PNG',
    message: IMAGE_FORMAT_MESSAGE,
  },
  {
    name: 'broken base64',
    content: `${buildImageContent()}*`,
    message: 'The content is not a valid PNG',
  },
  {
    name: 'a data URL with no data',
    content: 'data:image/jpeg;base64,',
    message: 'The content is not a valid JPEG',
  },
  {
    name: 'an SVG labelled PNG',
    content: 'data:image/png;base64,PHN2Zy8+',
    message: 'The content is not a valid PNG',
  },
  {
    name: 'a PNG labelled WebP',
    content: `data:image/webp;base64,${IMAGE_DATA['image/png']}`,
    message: 'The content is not a valid WebP',
  },
];

export function buildImageInput(overrides: Partial<CreateArtifactInput> = {}): CreateArtifactInput {
  const input: CreateArtifactInput = {
    type: 'image',
    name: 'Board, desktop, after',
    content: buildImageContent(),
    image: { stage: 'after', screen: 'Board', size: 'desktop' },
    ...overrides,
  };

  return input;
}

// NOTE: made up, in the format of what `claude setup-token` prints
export function buildAiToken(): string {
  const token: string = `sk-ant-oat01-${randomUUID()}`;

  return token;
}

export function buildMcpToken(): string {
  const token: string = `mcp-${randomUUID()}`;

  return token;
}

// NOTE: a server of auth_type bearer for every run of ORGANIZATION
export function buildMcpServerInput(
  overrides: Partial<CreateMcpServerInput> = {},
): CreateMcpServerInput {
  const input: CreateMcpServerInput = {
    name: 'acme-docs',
    url: 'https://mcp.acme.example/mcp',
    auth_type: 'bearer',
    token: buildMcpToken(),
    organizations: [ORGANIZATION],
    stations: ['plan', 'build', 'review'],
    ...overrides,
  };

  return input;
}

export function buildTicketInput(): Types.CreateTicketInput {
  const input: Types.CreateTicketInput = {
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
  status: Types.RunReport['status'],
  artifacts?: Types.AttachArtifactInput[],
): Record<string, unknown> {
  const report: Record<string, unknown> = { status, ...(artifacts && { result: { artifacts } }) };

  return report;
}

// NOTE: a ticket's row as a read selects it: in the backlog, neither an epic nor a task
export function buildTicketColumns(
  overrides: Partial<Types.TicketColumns> = {},
): Types.TicketColumns {
  const now: number = Date.now();
  const row: Types.TicketColumns = {
    id: randomUUID(),
    key: 'GM-123',
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    type: 'chore',
    status: 'ready',
    origin: 'api',
    risk_level: null,
    risk_reason: null,
    organization: ORGANIZATION,
    repositories: [],
    tags: [],
    priority: null,
    dod: [],
    project_id: null,
    pipeline_id: randomUUID(),
    user_id: 'maya@example.com',
    station: 'intake',
    auto_approve: false,
    rank: -now,
    cost_cap_usd: null,
    checks_rounds: 0,
    parent_id: null,
    part_number: null,
    start_by_hand: false,
    parts_paused: false,
    created: now,
    modified: now,
    pipeline_config: 'a'.repeat(64),
    pipeline_version: 1,
    ...overrides,
  };

  return row;
}

// NOTE: a task of this epic as the model reads it: the first one, in the backlog and waiting for nothing
export function buildPartRow(
  epic_id: string,
  overrides: Partial<Types.PartRow> = {},
): Types.PartRow {
  const row: Types.PartRow = {
    number: 1,
    id: randomUUID(),
    key: 'GM-50',
    title: 'Store the parts of a ticket',
    status: 'ready',
    station: 'intake',
    repositories: ['Grey-Mother/forge'],
    start_by_hand: false,
    epic_id,
    parts_paused: false,
    cost_usd: 0,
    waits: [],
    ...overrides,
  };

  return row;
}

// NOTE: a part of a plan as a plan run reports it, with the two optional fields left out
export function buildReportedPart(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const part: Record<string, unknown> = {
    title: 'Store the parts of a ticket',
    description: 'Add the columns and the migration.',
    done: ['The migration adds the columns'],
    repositories: ['Grey-Mother/forge'],
    ...overrides,
  };

  return part;
}

// NOTE: parts of one repository, each waiting for the one before it, so every rule holds
export function buildReportedParts(count: number): Record<string, unknown>[] {
  const parts: Record<string, unknown>[] = Array.from({ length: count }, (_, index) =>
    buildReportedPart({ waits_for: index ? [index] : [] }),
  );

  return parts;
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
