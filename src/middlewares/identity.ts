import { Artifacts, Headers, Tickets, Tokens, Auth } from '../helpers/constants';
import { UnauthorizedError, ForbiddenError } from '../helpers/errors';
import { TokensService } from '../servers/tokens/tokens.service';
import { TokenActor } from '../servers/tokens/tokens.types';
import { AuthService } from '../servers/auth/auth.service';
import { isPersonalToken, isSent } from '../helpers/utils';
import { Actor } from '../servers/users/users.types';
import { Middleware, Context, Next } from 'koa';
import { readCookie } from '../helpers/cookies';
import { env } from '../helpers/env';

// NOTE: a member's role, used only on the agent routes, so an agent can create the artifacts it reports
const AGENT: Actor = {
  id: Artifacts.AGENT_USER_ID,
  email: Artifacts.AGENT_USER_ID,
  role: 'member',
};

declare module 'koa' {
  interface DefaultState {
    user: Actor;
    // NOTE: true when the request came with a token, a person's or a connected app's, and not from the UI
    token?: boolean;
  }
}

// NOTE: every router mounted after this needs a signed-in person; X-User-Id becomes their proven email
export function identity(authService: AuthService, tokensService: TokensService): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const user: Actor | undefined = env.AUTH_DISABLED
      ? toLocalUser(ctx)
      : await readPerson(ctx, authService, tokensService);

    if (user) actAs(ctx, user);
    else if (isAgentCall(ctx)) actAs(ctx, AGENT);
    else throw new UnauthorizedError('Sign in first');

    await next();
  };
}

async function readPerson(
  ctx: Context,
  authService: AuthService,
  tokensService: TokensService,
): Promise<Actor | undefined> {
  const tokenUser: Actor | undefined = await readTokenUser(ctx, tokensService);

  if (tokenUser) return tokenUser;

  const user: Actor | undefined = await readUser(ctx, authService);

  return user;
}

// NOTE: no Origin check: a browser never adds a token by itself, as it does a cookie
async function readTokenUser(
  ctx: Context,
  tokensService: TokensService,
): Promise<Actor | undefined> {
  const header: string = ctx.get(Headers.AUTHORIZATION);

  if (!header.startsWith(Tokens.SCHEME)) return undefined;

  const token: string = header.slice(Tokens.SCHEME.length);
  const found: TokenActor | undefined = await tokensService.getActor(token);

  if (!found && isPersonalToken(token))
    throw new UnauthorizedError('This token expired or was revoked: create a new one in Settings');

  if (!found) return undefined;

  const { actor, tokenId }: TokenActor = found;

  ctx.state.token = true;
  ctx.context.token_id = tokenId;

  return actor;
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
  const name: string = ctx.get(Headers.X_USER_ID) || Tickets.NO_USER_ID;
  const user: Actor = { id: name, email: name, role: 'admin' };

  return user;
}

// NOTE: forge-controller and the agent pods have no session; forge-ui drops this header value
function isAgentCall(ctx: Context): boolean {
  const isAgentRoute: boolean = Auth.AGENT_ROUTES.some(
    ({ method, path }) => method === ctx.method && path.test(ctx.path),
  );
  const isCall: boolean = isAgent(ctx) && isAgentRoute;

  return isCall;
}

function isAgent(ctx: Context): boolean {
  const isFromAgent: boolean = ctx.get(Headers.X_USER_ID) === Artifacts.AGENT_USER_ID;

  return isFromAgent;
}

function actAs(ctx: Context, user: Actor): void {
  ctx.state.user = user;
  ctx.req.headers[Headers.X_USER_ID] = user.email;
  ctx.context[Headers.X_USER_ID] = user.id;
}
