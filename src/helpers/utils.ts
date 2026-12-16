import { PipelineStation, PipelineBriefs, PipelineSkill } from '../servers/pipeline/pipeline.types';
import { PipelineAgent, PipelineCheck } from '../servers/pipeline/pipeline.types';
import { artifactSchema, Artifact } from '../servers/artifacts/artifacts.types';
import { PromptValues, TicketValues } from '../servers/tickets/tickets.types';
import { ArtifactRow } from '../integrations/postgres/postgres.types';
import { Http2ServerResponse, Http2ServerRequest } from 'http2';
import { Pipelines, Prompts, Common } from './constants';
import { IncomingMessage, ServerResponse } from 'http';
import HttpStatusCodes from 'http-status-codes';
import { randomBytes } from 'crypto';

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

// NOTE: the random end of the tag of a prompt's data blocks, new for every prompt
export function toDataSuffix(): string {
  const bytes: Buffer = randomBytes(Prompts.DATA_SUFFIX_BYTES);
  const suffix: string = bytes.toString(Prompts.DATA_SUFFIX_ENCODING);

  return suffix;
}

// NOTE: in helpers because the tickets service renders a run with it and the pipeline service sizes a station
export function toSystemPrompt(
  briefs: PipelineBriefs,
  station: PipelineStation,
  ticket: TicketValues,
  suffix: string,
): string {
  const { key, max_rounds, work, checks = [], advisors = [] }: PipelineStation = station;
  const { check, advise }: PipelineBriefs = briefs;
  const checksOn: PipelineCheck[] = checks.filter(({ enabled }) => enabled);
  const advisorsOn: PipelineCheck[] = advisors.filter(({ enabled }) => enabled);
  const reworks: boolean = !isEmpty(checksOn) && hasRework(max_rounds);
  const workBriefs: string[] = reworks ? [briefs.work, briefs.rework] : [briefs.work];
  const dataTag: string = `${Prompts.DATA_TAG}${suffix}`;
  const values: PromptValues = {
    ...toTicketData(ticket, dataTag),
    station: key,
    max_rounds: String(max_rounds),
    check_count: String(checksOn.length),
  };

  const sections: string[] = [
    fill(Prompts.TITLE, values),
    toHowSection(checksOn, advisorsOn, reworks, values, dataTag),
    toWorkerSection(work, workBriefs, values),
    ...toAgentsSection(Prompts.CHECKS_HEADING, Prompts.CHECK_TAG, checksOn, check, values),
    ...toAgentsSection(Prompts.ADVISORS_HEADING, Prompts.ADVISOR_TAG, advisorsOn, advise, values),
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
function fill(text: string, values: PromptValues): string {
  const filled: string = text.replace(Pipelines.PLACEHOLDER, (placeholder: string, name: string) =>
    isFilled(values, name) ? values[name] : placeholder,
  );

  return filled;
}

function isFilled(values: PromptValues, name: string): name is keyof PromptValues {
  const filled: boolean = Object.hasOwn(values, name);

  return filled;
}

// NOTE: what people wrote goes inside a data block; what forge makes stays bare, so it can sit mid-sentence
function toTicketData(ticket: TicketValues, dataTag: string): TicketValues {
  const data: TicketValues = {
    key: ticket.key,
    type: ticket.type,
    priority: ticket.priority,
    risk: ticket.risk,
    title: toDataBlock(ticket.title, dataTag),
    description: toDataBlock(ticket.description, dataTag),
    dod: toDataBlock(ticket.dod, dataTag),
    repositories: toDataBlock(ticket.repositories, dataTag),
    tags: toDataBlock(ticket.tags, dataTag),
    changes_requested: toDataBlock(ticket.changes_requested, dataTag),
  };

  return data;
}

function toDataBlock(value: string, dataTag: string): string {
  const block: string = value ? toBlock(dataTag, value, Prompts.DATA_NOTE) : Prompts.NONE;

  return block;
}

// NOTE: a part of the plan between its own tags, so its reader can tell where it starts and ends
function toBlock(tag: string, text: string, attribute: string = Common.EMPTY_STRING): string {
  const open: string = `${Prompts.TAG_OPEN}${tag}${attribute}${Prompts.TAG_CLOSE}`;
  const close: string = `${Prompts.TAG_END}${tag}${Prompts.TAG_CLOSE}`;
  const block: string = [open, text, close].join(Prompts.NEWLINE);

  return block;
}

function toNamedBlock(tag: string, name: string, text: string): string {
  const attribute: string = `${Prompts.NAME_OPEN}${name}${Prompts.NAME_CLOSE}`;
  const block: string = toBlock(tag, text, attribute);

  return block;
}

// NOTE: the note and the step of the checks, and of the advisors, are left out when none is on
function toHowSection(
  checksOn: PipelineCheck[],
  advisorsOn: PipelineCheck[],
  reworks: boolean,
  values: PromptValues,
  dataTag: string,
): string {
  const hasChecks: boolean = !isEmpty(checksOn);
  const hasAdvisors: boolean = !isEmpty(advisorsOn);
  const checksStep: string = reworks ? Prompts.CHECKS_STEP : Prompts.CHECKS_ONCE_STEP;
  const notes: string[] = [
    Prompts.HOW_HEADING,
    Prompts.HOW_INTRO,
    Prompts.WORKER_NOTE,
    ...(hasChecks ? [Prompts.CHECKS_NOTE] : []),
    ...(hasAdvisors ? [Prompts.ADVISORS_NOTE] : []),
    Prompts.SKILLS_NOTE,
    `${Prompts.DATA_NOTE_START}${dataTag}${Prompts.DATA_NOTE_END}`,
  ];

  const steps: string[] = [
    Prompts.WORK_STEP,
    ...(hasChecks ? [checksStep] : []),
    ...(hasAdvisors ? [Prompts.ADVISORS_STEP] : []),
    Prompts.OUTPUT_STEP,
  ];

  const numbered: string[] = [Prompts.STEPS_INTRO, ...toNumbered(steps, values)];
  const lists: string[] = [notes.join(Prompts.NEWLINE), numbered.join(Prompts.NEWLINE)];
  const section: string = lists.join(Prompts.SECTION_SEPARATOR);

  return section;
}

function toNumbered(steps: string[], values: PromptValues): string[] {
  const numbered: string[] = steps.map(
    (step, i) => `${i + Prompts.FIRST_STEP}${Prompts.STEP_SEPARATOR}${fill(step, values)}`,
  );

  return numbered;
}

// NOTE: the worker's own instructions, in the one block the plan addresses to its reader
function toWorkerSection(work: PipelineAgent, briefs: string[], values: PromptValues): string {
  const text: string = toAgentText(work, briefs, values);
  const section: string = `${Prompts.WORKER_HEADING}${Prompts.NEWLINE}${toBlock(Prompts.WORKER_TAG, text)}`;

  return section;
}

// NOTE: the agent's own system prompt, then its role's briefs, then the names of its skills
function toAgentText(agent: PipelineAgent, briefs: string[], values: PromptValues): string {
  const names: string[] = agent.skills.map(({ name }) => name);
  const skills: string = `${Prompts.SKILLS_PREFIX}${names.join(Prompts.SKILL_SEPARATOR)}`;
  const texts: string[] = [
    ...[agent.system_prompt, ...briefs].map((text) => fill(text, values)),
    ...(isEmpty(names) ? [] : [skills]),
  ];

  const text: string = texts.join(Prompts.SECTION_SEPARATOR);

  return text;
}

// NOTE: no section without an agent that is on; each agent's prompt is one block a subagent gets whole
function toAgentsSection(
  heading: string,
  tag: string,
  agents: PipelineCheck[],
  brief: string,
  values: PromptValues,
): string[] {
  const texts: string[] = agents.map((agent) => {
    const { name, title, description }: PipelineCheck = agent;
    const prompt: string = toAgentText(agent, [brief], values);
    const lines: string[] = [
      `${Prompts.NAME_PREFIX}${name}${Prompts.NAME_SEPARATOR}${title}`,
      description,
      toNamedBlock(tag, name, prompt),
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
  const entries: [string, PipelineSkill][] = named.map((skill) => [skill.name, skill]);
  const byName: Map<string, PipelineSkill> = new Map(entries);
  const skills: PipelineSkill[] = [...byName.values()].toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );

  const texts: string[] = skills.map(({ name, description, content }) => {
    const heading: string = `${Prompts.NAME_PREFIX}${name}${Prompts.NAME_SEPARATOR}${description}`;
    const block: string = toNamedBlock(Prompts.SKILL_TAG, name, content);
    const text: string = `${heading}${Prompts.NEWLINE}${block}`;

    return text;
  });

  const section: string[] = isEmpty(skills) ? [] : [Prompts.SKILLS_HEADING, ...texts];

  return section;
}
