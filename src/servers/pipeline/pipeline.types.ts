import { RISK_LEVELS, RiskLevel } from '../tickets/tickets.types';
import { EFFORTS, Effort } from '../models/models.types';
import { Pipelines } from '../../helpers/constants';
import { z } from 'zod';

// NOTE: the stations of a pipeline, in the order a ticket goes through them; the order is forge's code
export const STATION_KEYS = ['plan', 'build', 'review', 'deploy'] as const;

export type StationKey = (typeof STATION_KEYS)[number];

// NOTE: the briefs that tell an agent its role in the run: the worker's (and its rework, when checks can send work back), a check's and an advisor's; briefs.station is the template they are put in
export const BRIEF_KEYS = ['work', 'rework', 'check', 'advise'] as const;

export type BriefKey = (typeof BRIEF_KEYS)[number];

// NOTE: no OpenAPI contract covers the file, so its rules are here; every object is strict
const nameSchema = z.string().regex(Pipelines.NAME, 'is not snake_case');
const modelSchema = z.string().regex(Pipelines.MODEL, 'is not a model name');
const effortSchema = z.enum(EFFORTS);
const limitSchema = z.number().int().min(Pipelines.MIN_LIMIT).max(Pipelines.MAX_LIMIT);

const fileAgentSchema = z
  .object({
    title: z.string().min(1),
    description: z.string(),
    model: modelSchema.optional(),
    effort: effortSchema.optional(),
    skills: z.array(z.string()).optional(),
    system_prompt: z.string(),
  })
  .strict();

const fileSkillSchema = z
  .object({
    description: z.string(),
    content: z.string(),
  })
  .strict();

const fileStationSchema = z
  .object({
    work: z.string(),
    checks: z.array(z.string()).optional(),
    advisors: z.array(z.string()).optional(),
    off: z.array(z.string()).optional(),
    max_rounds: limitSchema.optional(),
  })
  .strict();

const fileGateSchema = z.object({ title: z.string().min(1), after: z.enum(STATION_KEYS) }).strict();

const riskSchema = z.object({ gates: z.array(z.string()) }).strict();

const briefsSchema = z
  .object({
    work: z.string(),
    rework: z.string(),
    check: z.string(),
    advise: z.string(),
    station: z.string(),
  })
  .strict();

// NOTE: what a run of a station is asked to do; changes follows it once a person asked for changes at the station's gate.
// On a build run only: ui_changes once a person asked for changes at ui_check, and conflicts and failed_checks while a
// pull request of the ticket has them
const taskSchema = z
  .object({
    task: z.string(),
    changes: z.string().optional(),
    ui_changes: z.string().optional(),
    conflicts: z.string().optional(),
    failed_checks: z.string().optional(),
  })
  .strict();

const defaultsSchema = z
  .object({
    max_attempts: limitSchema,
    max_rounds: limitSchema,
    model: modelSchema.optional(),
    effort: effortSchema.optional(),
  })
  .strict();

// NOTE: pipeline.yaml as it is written; its texts and what its names point at are checked after it parses
export const pipelineFileSchema = z
  .object({
    version: z.literal(Pipelines.VERSION),
    defaults: defaultsSchema,
    briefs: briefsSchema,
    tasks: z.record(z.enum(STATION_KEYS), taskSchema),
    agents: z.record(nameSchema, fileAgentSchema),
    skills: z.record(nameSchema, fileSkillSchema),
    stations: z.record(z.enum(STATION_KEYS), fileStationSchema),
    gates: z.record(nameSchema, fileGateSchema),
    risks: z.record(z.enum(RISK_LEVELS), riskSchema),
  })
  .strict();

export type PipelineFile = z.infer<typeof pipelineFileSchema>;
export type FileAgent = z.infer<typeof fileAgentSchema>;
export type FileSkill = z.infer<typeof fileSkillSchema>;
export type FileStation = z.infer<typeof fileStationSchema>;
export type PipelineRisk = z.infer<typeof riskSchema>;
export type PipelineDefaults = z.infer<typeof defaultsSchema>;
export type PipelineBriefs = z.infer<typeof briefsSchema>;
export type PipelineTask = z.infer<typeof taskSchema>;

export interface PipelineSkill {
  name: string;
  description: string;
  content: string;
}

// NOTE: where an agent's model or effort comes from: its own, saved or in the file, or the file's defaults
export type ValueSource = 'agent' | 'default';

// NOTE: each value has its _from, and none is there without the other
export interface AgentValues {
  model?: string;
  model_from?: ValueSource;
  effort?: Effort;
  effort_from?: ValueSource;
}

// NOTE: an agent in the resolved form: its skills whole, its model and effort resolved
export interface PipelineAgent extends AgentValues {
  name: string;
  title: string;
  description: string;
  system_prompt: string;
  skills: PipelineSkill[];
}

// NOTE: an agent as a station's check or advisor; enabled is false when the station's `off` names it
export interface PipelineCheck extends PipelineAgent {
  enabled: boolean;
}

// NOTE: what the opening tag of a block in a run's system prompt may carry
export interface BlockAttributes {
  name?: string;
  model?: string;
  effort?: Effort;
  skills?: string[];
}

// NOTE: the channel forge posts merged tickets to: its name without the #, or its ID
export interface PipelineSlack {
  channel: string;
}

export interface PipelineStation {
  key: StationKey;
  max_rounds: number;
  work: PipelineAgent;
  checks?: PipelineCheck[];
  advisors?: PipelineCheck[];
  // NOTE: of deploy only, and from SLACK_CHANNEL, not the file: the chart's file is the same for every install
  slack?: PipelineSlack;
}

export interface PipelineGate {
  name: string;
  title: string;
  after: StationKey;
}

// NOTE: the resolved form (Pipeline in swagger.yaml): what forge answers and stamps on a ticket
export interface Pipeline {
  version: typeof Pipelines.VERSION;
  defaults: PipelineDefaults;
  briefs: PipelineBriefs;
  tasks: Record<StationKey, PipelineTask>;
  stations: PipelineStation[];
  gates: PipelineGate[];
  risks: Record<RiskLevel, PipelineRisk>;
  config: string;
}
