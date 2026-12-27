import { TOKEN_ACCESS, TokenAccess, TokenOwner } from '../tokens/tokens.types';
import { AdapterPayload } from 'oidc-provider';
import type Provider from 'oidc-provider';
import { z } from 'zod';

export type Details = Awaited<ReturnType<Provider['interactionDetails']>>;
export type Client = Awaited<ReturnType<Provider['Client']['find']>>;
export type Grant = InstanceType<Provider['Grant']>;
export type RefreshToken = InstanceType<Provider['RefreshToken']>;

export interface OauthClient {
  name: string;
  host: string;
  known: boolean;
  redirect_host: string;
}

export interface Interaction {
  client: OauthClient;
  access: TokenAccess[];
}

// NOTE: mirrors AnswerOauthInteraction in swagger.yaml, which already validated the body
export const answerSchema = z.object({
  decision: z.enum(['allow', 'refuse']),
  access: z.enum(TOKEN_ACCESS).optional(),
});

export type AnswerInput = z.infer<typeof answerSchema>;

export interface NextStep {
  url: string;
}

// NOTE: RFC 9728: tells a client which server signs people in to /mcp
export interface ResourceMetadata {
  resource: string;
  resource_name: string;
  authorization_servers: string[];
  scopes_supported: readonly TokenAccess[];
  bearer_methods_supported: string[];
}

export interface FoundOwner extends Omit<TokenOwner, 'access'> {
  data: AdapterPayload;
}
