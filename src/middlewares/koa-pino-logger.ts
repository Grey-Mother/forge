import { Common, Oauth, Auth, Logs } from '../helpers/constants';
import { isServerError } from '../helpers/utils';
import { Middleware, Context, Next } from 'koa';
import { logger } from '../helpers/logger';

export function koaPinoLogger(): Middleware {
  return async function (ctx: Context, next: Next): Promise<void> {
    const start: Date = new Date();

    await next();

    const dontLog: boolean = Logs.UNLOGGED_PATHS.includes(ctx.path);

    if (dontLog) return;

    const log: Record<string, unknown> = toLog(ctx, start);
    const logLevel: 'error' | 'info' = isServerError(ctx.response.status)
      ? Logs.LEVELS.ERROR
      : Logs.LEVELS.INFO;

    logger[logLevel](log, Common.INBOUND_REQUEST);
  };
}

// NOTE: the request and response, without the bodies of routes that must not log them
function toLog(ctx: Context, start: Date): Record<string, unknown> {
  const { context, query, request, response, _matchedRoute, path }: Context = ctx;
  // NOTE: without the query string, which can hold a person's email; query has it, redacted
  const url: string = _matchedRoute || path;
  const isPrivate: boolean = isOauth(path);
  const logQuery: boolean = !isCallback(_matchedRoute) && !isPrivate;
  const { location, ...headers }: Context['response']['headers'] = response.headers;
  const elapsed: string = `${Date.now() - start.getTime()}ms`;
  const isUnlogged: boolean = Common.UNLOGGED_BODY_ROUTES.some((route) => route === _matchedRoute);
  // NOTE: a request refused before its route is known, such as a 401, may be one of those
  const logBodies: boolean = Boolean(_matchedRoute) && !isUnlogged && !isPrivate;
  const log: Record<string, unknown> = {
    context,
    request: {
      method: request.method,
      url,
      ...(logQuery && { query }),
      headers: request.headers,
      ...(logBodies && { body: request.body }),
    },
    response: {
      status_code: response.status,
      headers: { ...headers, ...(location && !isPrivate && { location }) },
      ...(logBodies && { body: response.body }),
    },
    timestamp: new Date().toISOString(),
    elapsed,
  };

  return log;
}

function isOauth(path: string): boolean {
  const isTheirs: boolean = path.startsWith(Oauth.UNLOGGED_PREFIX);

  return isTheirs;
}

function isCallback(route?: string): boolean {
  const isSignInAnswer: boolean = route === Auth.CALLBACK_ROUTE;

  return isSignInAnswer;
}
