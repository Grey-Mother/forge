import { Context, Middleware, Next } from 'koa';
import { Common } from '../helpers/constants';
import { logger } from '../helpers/logger';

const excludedPaths: string[] = ['/health', '/metrics', '/favicon.ico'];

export function koaPinoLogger(): Middleware {
  return async function (ctx: Context, next: Next): Promise<void> {
    const start: Date = new Date();

    await next();

    const dontLog: boolean = excludedPaths.includes(ctx.path);

    if (dontLog) return;

    const log: Record<string, unknown> = toLog(ctx, start);

    // Treat 5xx responses as errors
    const logLevel: 'error' | 'info' = ctx.response.status >= 500 ? 'error' : 'info';

    logger[logLevel](log, Common.INBOUND_REQUEST);
  };
}

// NOTE: the request and response, without the bodies of routes that must not log them
function toLog(ctx: Context, start: Date): Record<string, unknown> {
  const { context, query, request, response, _matchedRoute, originalUrl } = ctx;
  const urlPrefix: string = _matchedRoute || originalUrl;
  const url: string = `${urlPrefix}?${request.querystring}`.replace(/\?$/, '');
  const elapsed: string = `${Date.now() - start.getTime()}ms`;
  const isUnlogged: boolean = Common.UNLOGGED_BODY_ROUTES.some((route) => route === _matchedRoute);

  const logBodies: boolean = !isUnlogged;
  const log: Record<string, unknown> = {
    context,
    request: {
      method: request.method,
      url: url,
      query,
      headers: request.headers,
      ...(logBodies && { body: request.body }),
    },
    response: {
      status_code: response.status,
      headers: response.headers,
      ...(logBodies && { body: response.body }),
    },
    timestamp: new Date().toISOString(),
    elapsed,
  };

  return log;
}
