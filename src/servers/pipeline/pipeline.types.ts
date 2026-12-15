import { RISK_LEVELS, RiskLevel } from '../tickets/tickets.types';
import { Pipelines } from '../../helpers/constants';
import { z } from 'zod';

// NOTE: the stations of a pipeline, in the order a ticket goes through them; the order is forge's code
export const STATION_KEYS = ['plan', 'build', 'review', 'deploy'] as const;

export type StationKey = (typeof STATION_KEYS)[number];

function hasText(lines: string[]): boolean {
  const text: string = lines.join(Pipelines.NEWLINE).trim();
  const filled: boolean = text.length > 0;

  return filled;
}

function fitsSkill(lines: string[]): boolean {
  const bytes: number = Buffer.byteLength(lines.join(Pipelines.NEWLINE));
  const fits: boolean = bytes <= Pipelines.MAX_SKILL_BYTES;

  return fits;
}

// NOTE: no OpenAPI contract covers the file, so its rules are here; every object is strict
const nameSchema = z.string().regex(Pipelines.NAME, 'is not snake_case');
const modelSchema = z.string().regex(Pipelines.MODEL, 'is not a model name');
const limitSchema = z.number().int().min(Pipelines.MIN_LIMIT).max(Pipelines.MAX_LIMIT);
// NOTE: a text is a list of lines, so a change to one sentence is one changed line in a diff
const textSchema = z.array(z.string()).refine(hasText, 'is empty');

const fileAgentSchema = z
  .object({
    title: z.string().min(1),
    description: z.string(),
    model: modelSchema.optional(),
    skills: z.array(z.string()).optional(),
    prompt: textSchema,
  })
  .strict();

const fileSkillSchema = z
  .object({
    description: z.string(),
    content: textSchema.refine(fitsSkill, 'is over 64 KB'),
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

const riskSchema = z
  .object({ skip: z.array(z.enum(STATION_KEYS)).optional(), gates: z.array(z.string()) })
  .strict();

const defaultsSchema = z
  .object({ max_attempts: limitSchema, max_rounds: limitSchema, model: modelSchema.optional() })
  .strict();

// NOTE: pipeline.json as it is written; what its names point at is checked after it parses
export const pipelineFileSchema = z
  .object({
    version: z.literal(Pipelines.VERSION),
    defaults: defaultsSchema,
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

export interface PipelineSkill {
  name: string;
  description: string;
  content: string;
}

// NOTE: an agent in the resolved form: its texts as one string, its skills whole, its model resolved
export interface PipelineAgent {
  name: string;
  title: string;
  description: string;
  model?: string;
  prompt: string;
  skills: PipelineSkill[];
}

// NOTE: an agent as a station's check or advisor; enabled is false when the station's `off` names it
export interface PipelineCheck extends PipelineAgent {
  enabled: boolean;
}

export interface PipelineStation {
  key: StationKey;
  max_rounds: number;
  work: PipelineAgent;
  checks?: PipelineCheck[];
  advisors?: PipelineCheck[];
}

export interface PipelineGate {
  name: string;
  title: string;
  after: StationKey;
}

// NOTE: the resolved form (Pipeline in swagger.yaml): what forge answers and stamps on a ticket
export interface Pipeline {
  defaults: PipelineDefaults;
  stations: PipelineStation[];
  gates: PipelineGate[];
  risks: Record<RiskLevel, PipelineRisk>;
  source: string;
}
