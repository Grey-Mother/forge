import { TokenEndpointResponseHelpers, TokenEndpointResponse } from 'openid-client';
import { z } from 'zod';

// NOTE: only an email the provider vouches for: forge matches invites on it
export const claimsSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  email_verified: z.literal(true),
  name: z.string().optional(),
});

export type Claims = z.infer<typeof claimsSchema>;

// NOTE: what the provider answers for a sign-in's code
export type Tokens = TokenEndpointResponse & TokenEndpointResponseHelpers;
