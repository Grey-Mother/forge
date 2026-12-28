import { McpServerRow } from '../../integrations/postgres/postgres.types';
import { z } from 'zod';

export const AUTH_TYPES = ['bearer', 'header'] as const;
// NOTE: the stations an agent works at; the database's check has them too
export const MCP_STATIONS = ['plan', 'build', 'review'] as const;

export type AuthType = (typeof AUTH_TYPES)[number];

// NOTE: these mirror swagger.yaml, which already validated the request; parsing only narrows the type
export const mcpServerIdSchema = z.object({ id: z.string() });

export type McpServerIdInput = z.infer<typeof mcpServerIdSchema>;

export const createMcpServerSchema = z.object({
  name: z.string(),
  url: z.string(),
  auth_type: z.enum(AUTH_TYPES),
  auth_header: z.string().optional(),
  token: z.string(),
  enabled: z.boolean().optional(),
  all_organizations: z.boolean().optional(),
  organizations: z.array(z.string()).optional(),
  stations: z.array(z.enum(MCP_STATIONS)),
});

export type CreateMcpServerInput = z.infer<typeof createMcpServerSchema>;

export const updateMcpServerSchema = createMcpServerSchema.partial();

export type UpdateMcpServerInput = z.infer<typeof updateMcpServerSchema>;

// NOTE: the only shape a person gets: strict, so neither the token nor the stored secret can slip in
export const mcpServerSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    url: z.string(),
    auth_type: z.enum(AUTH_TYPES),
    auth_header: z.string().optional(),
    enabled: z.boolean(),
    all_organizations: z.boolean(),
    organizations: z.array(z.string()),
    stations: z.array(z.enum(MCP_STATIONS)),
    token_set: z.boolean(),
    // NOTE: false when another AI_CREDENTIALS_KEY encrypted the token
    token_readable: z.boolean(),
    token_saved: z.iso.datetime(),
    created: z.iso.datetime(),
    modified: z.iso.datetime(),
  })
  .strict();

export type McpServer = z.infer<typeof mcpServerSchema>;

// NOTE: not paged, as there are a handful
export interface McpServerList {
  metadata: {
    total: number;
  };
  data: McpServer[];
}

// NOTE: how a server takes its token, as the request sent it
export type SentAuth = Pick<CreateMcpServerInput, 'auth_type' | 'auth_header'>;

export type SealedMcpToken = Pick<McpServerRow, 'secret' | 'token_saved'>;

export type McpServerChange = Partial<Omit<McpServerRow, 'id' | 'created'>>;

// NOTE: the pod sends the token as `<header>: <prefix><token>`
export interface RunMcpServer {
  name: string;
  url: string;
  header: string;
  prefix: string;
  token: string;
}

export interface UnavailableMcpServer {
  name: string;
  // NOTE: a text for people, not a code to compare
  reason: string;
}

// NOTE: the only answer that has tokens, for the agent pod
export interface RunMcpServers {
  servers: RunMcpServer[];
  unavailable: UnavailableMcpServer[];
}
