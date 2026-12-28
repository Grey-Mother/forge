import { Headers, Tokens, Oauth, Mcp } from '../helpers/constants';
import { TOKEN_ACCESS } from '../servers/tokens/tokens.types';
import { isPersonalToken, isSent } from '../helpers/utils';
import HttpStatusCodes from 'http-status-codes';
import { Middleware, Context, Next } from 'koa';
import { env } from '../helpers/env';

// NOTE: by the MCP standard, a 401 of /mcp tells the client where its person can sign in
export function challenge(): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    await next();

    if (!isRefusal(ctx)) return;

    const header: string = toHeader(ctx);

    ctx.set(Headers.WWW_AUTHENTICATE, header);
  };
}

function isRefusal(ctx: Context): boolean {
  const isRefused: boolean = ctx.path === Mcp.PATH && ctx.status === HttpStatusCodes.UNAUTHORIZED;

  return isRefused;
}

function toHeader(ctx: Context): string {
  const authorization: string = ctx.get(Headers.AUTHORIZATION);
  const token: string = authorization.slice(Tokens.SCHEME.length);
  const refusal: string = `${Tokens.SCHEME}${Oauth.INVALID_TOKEN}`;

  // NOTE: not where to sign in: this person chose a token, and their client may have no sign-in that forge takes
  if (isPersonalToken(token)) return refusal;

  const hasToken: boolean = isSent(authorization);
  const parts: string[] = [
    ...(hasToken ? [Oauth.INVALID_TOKEN] : []),
    `scope="${TOKEN_ACCESS.join(' ')}"`,
    `resource_metadata="${env.PUBLIC_URL}${Oauth.RESOURCE_PATH}"`,
  ];

  const header: string = `${Tokens.SCHEME}${parts.join(', ')}`;

  return header;
}
