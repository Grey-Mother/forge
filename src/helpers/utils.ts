import { PipelineStation, PipelineBriefs, PipelineSkill } from '../servers/pipeline/pipeline.types';
import { PipelineAgent, PipelineCheck } from '../servers/pipeline/pipeline.types';
import { artifactSchema, Artifact } from '../servers/artifacts/artifacts.types';
import { ArtifactRow } from '../integrations/postgres/postgres.types';
import { Http2ServerResponse, Http2ServerRequest } from 'http2';
import { TicketValues } from '../servers/tickets/tickets.types';
import { Pipelines, Prompts, Common } from './constants';
import { IncomingMessage, ServerResponse } from 'http';
import HttpStatusCodes from 'http-status-codes';

export function exit(code: number): void {
  process.exitCode = code;
  process.exit();
}

export type Callback = (
  req: IncomingMessage | Http2ServerRequest,
  res: ServerResponse | Http2ServerResponse,
) => Promise<void>;

// NOTE: Postgres text and jsonb cannot hold U+0000, so it is dropped before a value is stored
export function stripNul(text: string): string {
  const stripped: string = text.replaceAll(Common.NUL, Common.EMPTY_STRING);

  return stripped;
}

// NOTE: drops U+0000 from every string of a JSON document, keys included
export function stripNulFromDocument(document: Record<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = Object.entries(document).map(([key, value]) => [
    stripNul(key),
    stripNulDeep(value),
  ]);

  const stripped: Record<string, unknown> = Object.fromEntries(entries);

  return stripped;
}

function stripNulDeep(value: unknown): unknown {
  if (isString(value)) {
    const stripped: string = stripNul(value);

    return stripped;
  }

  if (Array.isArray(value)) {
    const stripped: unknown[] = value.map(stripNulDeep);

    return stripped;
  }

  if (isDocument(value)) {
    const stripped: Record<string, unknown> = stripNulFromDocument(value);

    return stripped;
  }

  return value;
}

// NOTE: a JSON object: not null and not a list
export function isDocument(value: unknown): value is Record<string, unknown> {
  const isRecord: boolean = isObject(value) && !Array.isArray(value);

  return isRecord;
}

// NOTE: typeof null is 'object', so null is checked apart
export function isObject(value: unknown): value is object {
  const isNonNull: boolean = typeof value === 'object' && value !== null;

  return isNonNull;
}

export function isString(value: unknown): value is string {
  const isText: boolean = typeof value === 'string';

  return isText;
}

export function isNumber(value: unknown): value is number {
  const isNumeric: boolean = typeof value === 'number';

  return isNumeric;
}

export function isServerError(status: number): boolean {
  const isServer: boolean = status >= HttpStatusCodes.INTERNAL_SERVER_ERROR;

  return isServer;
}

// NOTE: ctx.get returns '' for a header the caller did not send
export function isSent(header: string): boolean {
  const isPresent: boolean = header !== Common.EMPTY_STRING;

  return isPresent;
}

export function isEmpty(items: readonly unknown[]): boolean {
  const empty: boolean = items.length === 0;

  return empty;
}

// NOTE: a saved row as the API returns it: its times as ISO date-times
export function toArtifact(row: ArtifactRow): Artifact {
  const { created, modified, ...rest }: ArtifactRow = row;

  const artifact: Artifact = artifactSchema.parse({
    ...rest,
    created: new Date(created).toISOString(),
    modified: new Date(modified).toISOString(),
  });

  return artifact;
}

// NOTE: a run's system prompt: its station's whole plan in forge's layout, without the agents that are off; used by the tickets service for a run and by the pipeline service to size a station at load
export function toSystemPrompt(
  briefs: PipelineBriefs,
  station: PipelineStation,
  ticket: TicketValues,
): string {
  const { key, max_rounds, work, checks = [], advisors = [] }: PipelineStation = station;
  const checksOn: PipelineCheck[] = checks.filter(({ enabled }) => enabled);
  const advisorsOn: PipelineCheck[] = advisors.filter(({ enabled }) => enabled);
  const reworks: boolean = !isEmpty(checksOn) && hasRework(max_rounds);
  const workBriefs: string[] = reworks ? [briefs.work, briefs.rework] : [briefs.work];
  const values: Record<string, string> = {
    ...toTicketData(ticket),
    station: key,
    max_rounds: String(max_rounds),
    check_count: String(checksOn.length),
  };

  const sections: string[] = [
    fill(Prompts.TITLE, { station: key, key: ticket.key }),
    toHowSection(checksOn, advisorsOn, values),
    `${Prompts.WORKER_HEADING}${Prompts.NEWLINE}${toAgentText(work, workBriefs, values)}`,
    ...toAgentsSection(Prompts.CHECKS_HEADING, checksOn, briefs.check, values),
    ...toAgentsSection(Prompts.ADVISORS_HEADING, advisorsOn, briefs.advise, values),
    ...toSkillsSection([work, ...checksOn, ...advisorsOn]),
  ];

  const prompt: string = sections.join(Prompts.SECTION_SEPARATOR);

  return prompt;
}

// NOTE: a single round is the checks' one look: nothing goes back to the worker
function hasRework(maxRounds: number): boolean {
  const rework: boolean = maxRounds > Pipelines.SINGLE_ROUND;

  return rework;
}

// NOTE: one pass, so a placeholder inside a filled value stays as literal text
function fill(text: string, values: Record<string, string>): string {
  const filled: string = text.replace(
    Pipelines.PLACEHOLDER,
    (placeholder: string, name: string) => values[name] ?? placeholder,
  );

  return filled;
}

// NOTE: every ticket value inside forge's data block; an empty one stays empty
function toTicketData(ticket: TicketValues): Record<string, string> {
  const entries: [string, string][] = Object.entries(ticket).map(([name, value]) => [
    name,
    toDataBlock(value),
  ]);

  const data: Record<string, string> = Object.fromEntries(entries);

  return data;
}

function toDataBlock(value: string): string {
  const escaped: string = value.replaceAll(
    Prompts.TICKET_DATA_END,
    Prompts.TICKET_DATA_END_ESCAPED,
  );

  const block: string = value
    ? `${Prompts.TICKET_DATA_OPEN}${escaped}${Prompts.TICKET_DATA_CLOSE}`
    : value;

  return block;
}

// NOTE: the steps of the checks and of the advisors are left out when none is on
function toHowSection(
  checksOn: PipelineCheck[],
  advisorsOn: PipelineCheck[],
  values: Record<string, string>,
): string {
  const steps: string[] = [
    Prompts.WORK_STEP,
    ...(isEmpty(checksOn) ? [] : [Prompts.CHECKS_STEP]),
    ...(isEmpty(advisorsOn) ? [] : [Prompts.ADVISORS_STEP]),
    Prompts.OUTPUT_STEP,
  ];

  const lines: string[] = [
    Prompts.HOW_HEADING,
    ...steps.map((step, i) => `${i + 1}${Prompts.STEP_SEPARATOR}${fill(step, values)}`),
  ];

  const section: string = lines.join(Prompts.NEWLINE);

  return section;
}

// NOTE: the agent's own system prompt, then its role's briefs, then the names of its skills
function toAgentText(
  agent: PipelineAgent,
  briefs: string[],
  values: Record<string, string>,
): string {
  const names: string[] = agent.skills.map(({ name }) => name);
  const skills: string = `${Prompts.SKILLS_PREFIX}${names.join(Prompts.SKILL_SEPARATOR)}`;
  const texts: string[] = [
    ...[agent.system_prompt, ...briefs].map((text) => fill(text, values)),
    ...(isEmpty(names) ? [] : [skills]),
  ];

  const text: string = texts.join(Prompts.SECTION_SEPARATOR);

  return text;
}

// NOTE: no section without an agent that is on
function toAgentsSection(
  heading: string,
  agents: PipelineCheck[],
  brief: string,
  values: Record<string, string>,
): string[] {
  const texts: string[] = agents.map((agent) => {
    const { name, title, description }: PipelineCheck = agent;
    const lines: string[] = [
      `${Prompts.NAME_PREFIX}${name}${Prompts.NAME_SEPARATOR}${title}`,
      description,
      toAgentText(agent, [brief], values),
    ];

    const text: string = lines.join(Prompts.NEWLINE);

    return text;
  });

  const section: string[] = isEmpty(agents) ? [] : [heading, ...texts];

  return section;
}

// NOTE: each skill an agent of the run names, written once, in name order
function toSkillsSection(agents: PipelineAgent[]): string[] {
  const named: PipelineSkill[] = agents.flatMap(({ skills }) => skills);
  const byName: Map<string, PipelineSkill> = new Map(named.map((skill) => [skill.name, skill]));
  const skills: PipelineSkill[] = [...byName.values()].toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );

  const texts: string[] = skills.map(
    ({ name, description, content }) =>
      `${Prompts.NAME_PREFIX}${name}${Prompts.NAME_SEPARATOR}${description}${Prompts.NEWLINE}${content}`,
  );

  const section: string[] = isEmpty(skills) ? [] : [Prompts.SKILLS_HEADING, ...texts];

  return section;
}
