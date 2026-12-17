import { ROLE_PERMISSIONS, Permission, Actor } from '../servers/users/users.types';
import { ForbiddenError } from '../helpers/errors';
import { Middleware, Context, Next } from 'koa';

export function can({ role }: Actor, permission: Permission): boolean {
  const isAllowed: boolean = ROLE_PERMISSIONS[role].includes(permission);

  return isAllowed;
}

// NOTE: only a person whose role has the permission; runs after identity, which sets the person
export function allow(permission: Permission): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const user: Actor = ctx.state.user;

    if (!can(user, permission)) throw new ForbiddenError(`Your role, ${user.role}, cannot do this`);

    await next();
  };
}
