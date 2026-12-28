import { TokenRow } from '../../integrations/postgres/postgres.types';
import { ActorRow, Actor, Role } from '../users/users.types';
import { z } from 'zod';

export const TOKEN_ACCESS = ['read', 'write', 'approve'] as const;

export type TokenAccess = (typeof TOKEN_ACCESS)[number];

// NOTE: how long a token may work; every token ends
export const TOKEN_DAYS = [7, 30, 60, 90] as const;

// NOTE: the most a token acts as; its owner's own role still limits it, and none acts as an admin
export const ACCESS_ROLES: Record<TokenAccess, Role> = {
  read: 'viewer',
  write: 'member',
  approve: 'approver',
};

export const tokenSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    access: z.enum(TOKEN_ACCESS),
    // NOTE: who published the app, on one that signed in by itself; a personal token has none
    host: z.string().optional(),
    expires: z.iso.datetime(),
    last_used: z.iso.datetime().optional(),
    created: z.iso.datetime(),
  })
  .strict();

export type Token = z.infer<typeof tokenSchema>;

// NOTE: the only answer that has the secret itself; forge keeps its hash
export interface CreatedToken extends Token {
  token: string;
}

export interface TokenList {
  data: Token[];
}

// NOTE: mirrors CreateToken in swagger.yaml, which already validated the body; parsing only narrows the type
export const createTokenSchema = z.object({
  name: z.string().trim(),
  access: z.enum(TOKEN_ACCESS).default('write'),
  expires_in_days: z.literal(TOKEN_DAYS).default(90),
});

export type CreateTokenInput = z.infer<typeof createTokenSchema>;

// NOTE: whose token it is, with the role they have now
export interface TokenOwner extends ActorRow, Pick<TokenRow, 'access' | 'last_used'> {
  token_id: string;
}

// NOTE: who a token acts as, and which token it was, for the logs
export interface TokenActor {
  actor: Actor;
  tokenId: string;
}
