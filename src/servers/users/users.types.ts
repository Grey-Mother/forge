import { aiCredentialSchema } from '../ai-credentials/ai-credentials.types';
import { UserRow } from '../../integrations/postgres/postgres.types';
import { z } from 'zod';

export const ROLES = ['viewer', 'member', 'approver', 'admin'] as const;
export const USER_STATUSES = ['invited', 'active', 'disabled'] as const;
export const SETTABLE_USER_STATUSES = ['active', 'disabled'] as const;

export type Role = (typeof ROLES)[number];

export type Permission =
  | 'tickets:write'
  | 'tickets:delete'
  | 'gates:decide'
  | 'risks:ungate'
  | 'artifacts:write'
  | 'artifacts:delete'
  | 'users:manage'
  | 'models:manage'
  | 'mcp-servers:manage';

const MEMBER_PERMISSIONS: Permission[] = ['tickets:write', 'artifacts:write'];

const APPROVER_PERMISSIONS: Permission[] = [...MEMBER_PERMISSIONS, 'gates:decide', 'risks:ungate'];

// NOTE: what each role can do besides reading, which every signed-in person can
export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  viewer: [],
  member: MEMBER_PERMISSIONS,
  approver: APPROVER_PERMISSIONS,
  admin: [
    ...APPROVER_PERMISSIONS,
    'tickets:delete',
    'artifacts:delete',
    'users:manage',
    'models:manage',
    'mcp-servers:manage',
  ],
};

export const userSchema = z
  .object({
    id: z.string(),
    email: z.string(),
    name: z.string().optional(),
    nickname: z.string().optional(),
    role: z.enum(ROLES),
    status: z.enum(USER_STATUSES),
    invited_by: z.string().optional(),
    created: z.string(),
    modified: z.string(),
    // NOTE: only in the list of people, and only for admins
    ai_credentials: z.array(aiCredentialSchema).optional(),
  })
  .strict();

export type User = z.infer<typeof userSchema>;

// NOTE: who a request acts as: the signed-in person, or the local user with AUTH_DISABLED
export const actorSchema = userSchema.pick({
  id: true,
  email: true,
  name: true,
  nickname: true,
  role: true,
});

export type Actor = z.infer<typeof actorSchema>;

export type ActorRow = Pick<UserRow, 'id' | 'email' | 'name' | 'nickname' | 'role'>;

export interface Me extends Actor {
  permissions: Permission[];
}

// NOTE: these mirror swagger.yaml, which already validated the body; parsing only narrows the type
export const createUserSchema = z.object({ email: z.string(), role: z.enum(ROLES) });

export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserSchema = z.object({
  role: z.enum(ROLES).optional(),
  status: z.enum(SETTABLE_USER_STATUSES).optional(),
});

export type UpdateUserInput = z.infer<typeof updateUserSchema>;

// NOTE: an empty nickname takes it away
export const updateMeSchema = z.object({ nickname: z.string().trim() });

export type UpdateMeInput = z.infer<typeof updateMeSchema>;

// NOTE: who the provider says signed in
export interface Identity {
  subject: string;
  email: string;
  name?: string;
}

export interface UserList {
  metadata: {
    limit: number;
    page: number;
    total: number;
  };
  data: User[];
}

export interface UserPage {
  data: User[];
  total: number;
}

export interface CountedUser {
  user: UserRow;
  total: number;
}
