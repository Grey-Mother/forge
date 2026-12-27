import { AiCredentialRow } from '../../integrations/postgres/postgres.types';
import { z } from 'zod';

export const AI_PROVIDERS = ['claude'] as const;
export const AI_PROBLEMS = ['refused', 'limit'] as const;
export const PAYERS = ['plan', 'gateway'] as const;
export const FALLBACK_REASONS = ['no_token', ...AI_PROBLEMS] as const;

export type AiProvider = (typeof AI_PROVIDERS)[number];
export type AiProblem = (typeof AI_PROBLEMS)[number];
export type Payer = (typeof PAYERS)[number];
export type FallbackReason = (typeof FALLBACK_REASONS)[number];

// NOTE: these mirror swagger.yaml, which already validated the request; parsing only narrows the type
export const aiProviderSchema = z.object({ provider: z.enum(AI_PROVIDERS) });

export type AiProviderInput = z.infer<typeof aiProviderSchema>;

export const saveAiCredentialSchema = z.object({ token: z.string() });

export type SaveAiCredentialInput = z.infer<typeof saveAiCredentialSchema>;

export const aiCredentialSchema = z
  .object({
    user_id: z.uuid(),
    provider: z.enum(AI_PROVIDERS),
    problem: z.enum(AI_PROBLEMS).optional(),
    last_failed: z.iso.datetime().optional(),
    created: z.iso.datetime(),
  })
  .strict();

export type AiCredential = z.infer<typeof aiCredentialSchema>;

export interface AiCredentialList {
  metadata: {
    limit: number;
    page: number;
    total: number;
  };
  data: AiCredential[];
}

export type ShownRow = Omit<AiCredentialRow, 'secret'>;

// NOTE: whose token it is, and the token as it is stored
export type SealedToken = Pick<AiCredentialRow, 'user_id' | 'provider' | 'secret'>;

// NOTE: the only answer that has the token, for the agent pod
export interface RunAiCredential {
  provider: AiProvider;
  token: string;
}
