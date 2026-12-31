import { z } from 'zod';

// NOTE: how hard a model works on an answer, the lowest first
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type Effort = (typeof EFFORTS)[number];

export interface Model {
  id: string;
  // NOTE: the levels the model supports; empty when it takes none
  efforts: Effort[];
}

// NOTE: a row of the effort table; the names its pattern matches take these levels
export interface ModelEfforts {
  models: RegExp;
  efforts: Effort[];
}

export interface ModelList {
  metadata: {
    source: 'gateway' | 'builtin';
    // NOTE: whether the latest fetch worked; error says why it did not
    available: boolean;
    fetched?: string;
    error?: string;
  };
  data: Model[];
}

// NOTE: the last good answer of the gateway, and when it came; the built-in list was never fetched
export interface KnownModels {
  models: Model[];
  fetched?: number;
}

export const agentSettingsSchema = z
  .object({
    name: z.string(),
    model: z.string().optional(),
    effort: z.enum(EFFORTS).optional(),
    modified: z.iso.datetime().optional(),
    modified_by: z.string().optional(),
  })
  .strict();

// NOTE: what an admin saved for an agent of the pipeline; only its name once nothing is saved
export type AgentSettings = z.infer<typeof agentSettingsSchema>;

// NOTE: these mirror swagger.yaml, which already validated the body; null clears a value, a field left out keeps it
export const saveSettingsSchema = z.object({
  model: z.string().nullish(),
  effort: z.enum(EFFORTS).nullish(),
});

export type SaveSettingsInput = z.infer<typeof saveSettingsSchema>;

// NOTE: the two values an admin can save for an agent
export type SettingValues = Pick<AgentSettings, 'model' | 'effort'>;
