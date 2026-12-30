import {
  ROLE_PERMISSIONS,
  actorSchema,
  Permission,
  ActorRow,
  Actor,
} from '../servers/users/users.types';
import { ArtifactSummaryRow, artifactSchema, Artifact } from '../servers/artifacts/artifacts.types';
import { PipelineStation, PipelineBriefs, PipelineSkill } from '../servers/pipeline/pipeline.types';
import { BlockAttributes, PipelineAgent, PipelineCheck } from '../servers/pipeline/pipeline.types';
import { ImageMimeType, ImageContent, ArtifactType } from '../servers/artifacts/artifacts.types';
import { artifactSummarySchema, ArtifactSummary } from '../servers/artifacts/artifacts.types';
import { PullRequestKey, JudgedVerdict, CountedGate } from '../servers/tickets/tickets.types';
import { StationValues, LinkedTicket, RunValues } from '../servers/tickets/tickets.types';
import { Pipelines, Prompts, Common, GitHub, Tokens, Names } from './constants';
import { ArtifactRow } from '../integrations/postgres/postgres.types';
import { Http2ServerResponse, Http2ServerRequest } from 'http2';
import { CountedRun } from '../servers/tickets/tickets.types';
import { WAIT_TEXTS, Artifacts, Tickets } from './constants';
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

// NOTE: a name people see in place of an email: it must not look like one, turn the text around it, or be blank
export function isDisplayName(name: string): boolean {
  const normalized: string = name.normalize('NFKC');
  const visible: string = normalized.replace(Names.INVISIBLE, Common.EMPTY_STRING);
  const isShowable: boolean = isSent(visible) && !Names.REFUSED.test(normalized);

  return isShowable;
}

// NOTE: Postgres text and jsonb cannot hold U+0000, so it is dropped before a value is stored
export function stripNul(text: string): string {
  const stripped: string = text.replaceAll(Common.NUL, Common.EMPTY_STRING);

  return stripped;
}

// NOTE: line 1 is the first, as forge-ui counts them; the newline a text ends with starts no line
export function toLines(text: string): string[] {
  const lines: string[] = text
    .replace(Tickets.LAST_NEWLINE, Common.EMPTY_STRING)
    .split(Tickets.LINE_BREAK);

  return lines;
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

// NOTE: lower case, as GitHub compares logins and as a ticket's `organization` holds one
export function toLogin(name: string): string {
  const login: string = name.toLowerCase();

  return login;
}

// NOTE: the owner of an owner/name repository, in lower case
export function ownerOf(repository: string): string {
  const separator: number = repository.indexOf(GitHub.REPO_SEPARATOR);
  const owner: string = toLogin(repository.slice(0, separator));

  return owner;
}

export function isHttps(protocol: string): boolean {
  const isSecure: boolean = protocol === Common.HTTPS_PROTOCOL;

  return isSecure;
}

// NOTE: the database has null for what a person has not set, and an actor leaves it out
export function toActor({ name, nickname, ...row }: ActorRow): Actor {
  const actor: Actor = actorSchema.parse({
    ...row,
    ...(name && { name }),
    ...(nickname && { nickname }),
  });

  return actor;
}

// NOTE: whether the role of the person who makes a request has the permission
export function can({ role }: Actor, permission: Permission): boolean {
  const isAllowed: boolean = ROLE_PERMISSIONS[role].includes(permission);

  return isAllowed;
}

export function isEmpty(items: readonly unknown[]): boolean {
  const empty: boolean = items.length === 0;

  return empty;
}

export function isOne(count: number): boolean {
  const one: boolean = count === 1;

  return one;
}

// NOTE: a saved row as the API returns it: its times as ISO date-times, and image only when it has one
export function toArtifact(row: ArtifactRow): Artifact {
  const { created, modified, image, ...rest }: ArtifactRow = row;

  const artifact: Artifact = artifactSchema.parse({
    ...rest,
    ...(image && { image }),
    created: new Date(created).toISOString(),
    modified: new Date(modified).toISOString(),
  });

  return artifact;
}

// NOTE: a row read without its content, as the API lists it
export function toArtifactSummary(row: ArtifactSummaryRow): ArtifactSummary {
  const { created, modified, image, ...rest }: ArtifactSummaryRow = row;

  const summary: ArtifactSummary = artifactSummarySchema.parse({
    ...rest,
    ...(image && { image }),
    created: new Date(created).toISOString(),
    modified: new Date(modified).toISOString(),
  });

  return summary;
}

export function isImage(type: ArtifactType): boolean {
  const isPicture: boolean = type === 'image';

  return isPicture;
}

// NOTE: undefined when the content is not a base64 data URL of an image forge takes
export function toImageContent(content: string): ImageContent | undefined {
  const [prefix, mimeType]: string[] = Artifacts.DATA_URL.exec(content) ?? [];

  if (!isImageMimeType(mimeType)) return undefined;

  const image: ImageContent = { mimeType, data: content.slice(prefix.length) };

  return image;
}

function isImageMimeType(mimeType: string): mimeType is ImageMimeType {
  const isTaken: boolean = Object.hasOwn(Artifacts.IMAGE_FORMATS, mimeType);

  return isTaken;
}

// NOTE: one pass, so a placeholder inside a filled value stays as literal text; a name without a value is left as written
export function fill(text: string, values: Record<string, string>): string {
  const filled: string = text.replace(Pipelines.PLACEHOLDER, (placeholder: string, name: string) =>
    Object.hasOwn(values, name) ? values[name] : placeholder,
  );

  return filled;
}

// NOTE: in helpers because the tickets service renders a run with it and the pipeline service sizes a station
export function toSystemPrompt(briefs: PipelineBriefs, station: PipelineStation): string {
  const { key, max_rounds, work, checks = [], advisors = [] }: PipelineStation = station;
  const checksOn: PipelineCheck[] = checks.filter(({ enabled }) => enabled);
  const advisorsOn: PipelineCheck[] = advisors.filter(({ enabled }) => enabled);
  const reworks: boolean = !isEmpty(checksOn) && hasRework(max_rounds);
  const workBriefs: string[] = reworks ? [briefs.work, briefs.rework] : [briefs.work];
  const run: RunValues = {
    station: key,
    max_rounds: String(max_rounds),
    check_count: String(checksOn.length),
  };

  const values: StationValues = {
    ...run,
    worker: toAgentBlock(Prompts.WORKER_TAG, work, workBriefs, run),
    checks: toAgentBlocks(Prompts.CHECK_TAG, checksOn, briefs.check, run),
    advisors: toAgentBlocks(Prompts.ADVISOR_TAG, advisorsOn, briefs.advise, run),
    skills: toSkillBlocks([work, ...checksOn, ...advisorsOn]),
  };

  const filled: string = fill(briefs.station, values);
  // NOTE: a block with nothing in it leaves no gap, and the prompt ends at its last line
  const prompt: string = filled.replace(Prompts.BLANK_RUN, Prompts.SEPARATOR).trimEnd();

  return prompt;
}

// NOTE: a single round is the checks' one look: nothing goes back to the worker
function hasRework(maxRounds: number): boolean {
  const rework: boolean = maxRounds > Pipelines.SINGLE_ROUND;

  return rework;
}

// NOTE: a block's tag carries its name, its model, its effort and the skills its agent uses, when it has them
function toBlock(tag: string, text: string, attributes: BlockAttributes = {}): string {
  const { name, model, effort, skills = [] }: BlockAttributes = attributes;
  const named: string = name
    ? `${Prompts.NAME_OPEN}${name}${Prompts.ATTRIBUTE_CLOSE}`
    : Common.EMPTY_STRING;

  const modelled: string = model
    ? `${Prompts.MODEL_OPEN}${model}${Prompts.ATTRIBUTE_CLOSE}`
    : Common.EMPTY_STRING;

  const levelled: string = effort
    ? `${Prompts.EFFORT_OPEN}${effort}${Prompts.ATTRIBUTE_CLOSE}`
    : Common.EMPTY_STRING;

  const skilled: string = isEmpty(skills)
    ? Common.EMPTY_STRING
    : `${Prompts.SKILLS_OPEN}${skills.join(Prompts.SKILL_SEPARATOR)}${Prompts.ATTRIBUTE_CLOSE}`;

  const written: string = [named, modelled, levelled, skilled].join(Common.EMPTY_STRING);
  const open: string = `${Prompts.TAG_OPEN}${tag}${written}${Prompts.TAG_CLOSE}`;
  const close: string = `${Prompts.TAG_END}${tag}${Prompts.TAG_CLOSE}`;
  const block: string = [open, text, close].join(Prompts.NEWLINE);

  return block;
}

// NOTE: the agent's own system prompt, then its role's briefs; the worker's block has no name, and no model and effort, which are the answer's
function toAgentBlock(
  tag: string,
  agent: PipelineAgent,
  briefs: string[],
  run: RunValues,
  attributes: BlockAttributes = {},
): string {
  const skills: string[] = agent.skills.map((skill) => skill.name);
  const texts: string[] = [agent.system_prompt, ...briefs].map((text) => fill(text, run));
  const text: string = texts.join(Prompts.SEPARATOR);
  const block: string = toBlock(tag, text, { ...attributes, skills });

  return block;
}

// NOTE: one block per agent, each a prompt a subagent gets whole, its tag naming the model and effort it runs on; an empty text when none is on
function toAgentBlocks(
  tag: string,
  agents: PipelineCheck[],
  brief: string,
  run: RunValues,
): string {
  const blocks: string[] = agents.map((agent) => {
    const { name, model, effort }: PipelineCheck = agent;
    const block: string = toAgentBlock(tag, agent, [brief], run, { name, model, effort });

    return block;
  });

  const text: string = blocks.join(Prompts.SEPARATOR);

  return text;
}

// NOTE: each skill an agent of the run names, written once, in name order; a skill is not a text forge fills
function toSkillBlocks(agents: PipelineAgent[]): string {
  const named: PipelineSkill[] = agents.flatMap(({ skills }) => skills);
  const entries: [string, PipelineSkill][] = named.map((skill) => [skill.name, skill]);
  const byName: Map<string, PipelineSkill> = new Map(entries);
  const skills: PipelineSkill[] = [...byName.values()].toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );

  const blocks: string[] = skills.map(({ name, content }) =>
    toBlock(Prompts.SKILL_TAG, content, { name }),
  );

  const text: string = blocks.join(Prompts.SEPARATOR);

  return text;
}

// NOTE: such as "GM-6 is not started yet, GM-8 failed", in the API's warning and in what the MCP tools draw
export function toWaitText(tickets: LinkedTicket[]): string {
  const texts: string[] = tickets.map(({ key, status }) => `${key} ${WAIT_TEXTS[status]}`);
  const text: string = texts.join(Tickets.WAIT_SEPARATOR);

  return text;
}

function toTime(value: string | number): number {
  const time: number = new Date(value).getTime();

  return time;
}

function toDecidedTimes(gates: CountedGate[]): number[] {
  const times: number[] = gates.flatMap(({ decided }) => (decided ? [toTime(decided)] : []));

  return times;
}

export function isCodeReviewGate({ kind }: Pick<CountedGate, 'kind'>): boolean {
  const codeReview: boolean = kind === 'code_review';

  return codeReview;
}

function isChangesRequested({ status }: CountedGate): boolean {
  const changesRequested: boolean = status === 'changes_requested';

  return changesRequested;
}

export function isDecidedByForge({ decided_by }: Pick<CountedGate, 'decided_by'>): boolean {
  const byForge: boolean = decided_by === Tickets.DECIDED_BY_FORGE;

  return byForge;
}

export function isRequestChanges(verdict: JudgedVerdict): boolean {
  const requestChanges: boolean = verdict === 'request_changes';

  return requestChanges;
}

function isBuildRun({ station }: CountedRun): boolean {
  const build: boolean = station === 'build';

  return build;
}

export function isSucceededReview({ station, status }: Omit<CountedRun, 'created'>): boolean {
  const succeededReview: boolean = station === 'review' && status === 'succeeded';

  return succeededReview;
}

// NOTE: repositories are named in any case, by agents and people
export function isSamePullRequest(one: PullRequestKey, other: PullRequestKey): boolean {
  const isSameRepository: boolean = one.repository.toLowerCase() === other.repository.toLowerCase();
  const same: boolean = isSameRepository && one.number === other.number;

  return same;
}

// NOTE: the builds forge started after a refused review since a person last asked; one a gate started is no round
export function countReviewRounds(
  runs: readonly CountedRun[],
  gates: readonly CountedGate[],
): number {
  const reviewGates: CountedGate[] = gates.filter((gate) => isCodeReviewGate(gate));
  const decided: number[] = toDecidedTimes(reviewGates);
  const asked: CountedGate[] = reviewGates.filter(
    (gate) => isChangesRequested(gate) && !isDecidedByForge(gate),
  );

  const askedTimes: number[] = toDecidedTimes(asked);
  const lastAsked: number = Math.max(0, ...askedTimes);

  const rounds: CountedRun[] = runs.filter((run, index) => {
    const before: CountedRun | undefined = runs[index - 1];

    if (!before || !isBuildRun(run) || !isSucceededReview(before)) return false;

    const from: number = toTime(before.created);
    const to: number = toTime(run.created);
    const isStartedByGate: boolean = decided.some((time) => time > from && time <= to);
    const isRound: boolean = to > lastAsked && !isStartedByGate;

    return isRound;
  });

  const count: number = rounds.length;

  return count;
}

export function isPersonalToken(token: string): boolean {
  const isPersonal: boolean = token.startsWith(Tokens.PREFIX);

  return isPersonal;
}
