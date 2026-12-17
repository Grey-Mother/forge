import { UnauthorizedError, ForbiddenError } from '../helpers/errors';
import { Artifacts, Headers, Auth } from '../helpers/constants';
import { AuthService } from '../servers/auth/auth.service';
import { Actor } from '../servers/users/users.types';
import { Middleware, Context, Next } from 'koa';
import { readCookie } from '../helpers/cookies';
import { isSent } from '../helpers/utils';
import { env } from '../helpers/env';

declare module 'koa' {
  interface DefaultState {
    user: Actor;
  }
}

// NOTE: every router mounted after this needs a signed-in person; X-User-Id becomes their proven email
export function identity(authService: AuthService): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const user: Actor | undefined = env.AUTH_DISABLED
      ? toLocalUser(ctx)
      : await readUser(ctx, authService);

    if (user) actAs(ctx, user);
    else if (!isAgentRead(ctx)) throw new UnauthorizedError('Sign in first');

    await next();
  };
}

async function readUser(ctx: Context, authService: AuthService): Promise<Actor | undefined> {
  const token: string = readCookie(ctx, Auth.SESSION_COOKIE);

  if (!isSent(token)) return undefined;

  const user: Actor | undefined = await authService.getActor(token);

  if (user) checkOrigin(ctx);

  return user;
}

// NOTE: SameSite does not stop a page on another subdomain from writing with the person's cookie
function checkOrigin(ctx: Context): void {
  const isRead: boolean = Auth.SAFE_METHODS.some((method) => method === ctx.method);

  if (isRead || ctx.get(Headers.ORIGIN) === env.PUBLIC_URL) return;

  throw new ForbiddenError(`Changes are only taken from ${env.PUBLIC_URL}`);
}

function toLocalUser(ctx: Context): Actor {
  const name: string = ctx.get(Headers.X_USER_ID) || Auth.LOCAL_USER;
  const user: Actor = { id: name, email: name, role: 'admin' };

  return user;
}

// NOTE: forge-controller and the agent pods read a ticket with no session; forge-ui drops this header value
function isAgentRead(ctx: Context): boolean {
  const isTicketRead: boolean = isGet(ctx) && Auth.TICKET_PATH.test(ctx.path);
  const isRead: boolean = isAgent(ctx) && isTicketRead;

  return isRead;
}

function isAgent(ctx: Context): boolean {
  const isFromAgent: boolean = ctx.get(Headers.X_USER_ID) === Artifacts.AGENT_USER_ID;

  return isFromAgent;
}

function isGet(ctx: Context): boolean {
  const isRead: boolean = ctx.method === 'GET';

  return isRead;
}

function actAs(ctx: Context, user: Actor): void {
  ctx.state.user = user;
  ctx.req.headers[Headers.X_USER_ID] = user.email;
  ctx.context[Headers.X_USER_ID] = user.id;
}
