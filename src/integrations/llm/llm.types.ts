import { Effort } from '../../servers/models/models.types';
import { z } from 'zod';

const levelSchema = z.object({ supported: z.boolean() });

// NOTE: as Anthropic's Models API declares it; LiteLLM declares none
const effortSchema = z.discriminatedUnion('supported', [
  z.object({ supported: z.literal(false) }),
  z.object({
    supported: z.literal(true),
    low: levelSchema,
    medium: levelSchema,
    high: levelSchema,
    xhigh: levelSchema.nullish(),
    max: levelSchema,
  }),
]);

export const llmCapabilitiesSchema = z.object({ effort: effortSchema });

// NOTE: capabilities is read apart, so one of another shape never fails the list
const modelSchema = z.object({ id: z.string(), capabilities: z.unknown().optional() });

export const llmAnswerSchema = z.object({ data: z.array(modelSchema) });

export type LlmCapabilities = z.infer<typeof llmCapabilitiesSchema>;
export type LlmAnswerModel = z.infer<typeof modelSchema>;
export type LlmAnswer = z.infer<typeof llmAnswerSchema>;

// NOTE: efforts is left out when the gateway declares none for the model
export interface LlmModel {
  id: string;
  efforts?: Effort[];
}
