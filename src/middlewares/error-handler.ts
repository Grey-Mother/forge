import HttpStatusCodes, { getReasonPhrase } from 'http-status-codes';
import { InputValidationError } from 'openapi-validator-middleware';
import { Context, Middleware, Next } from 'koa';
import { Database } from '../helpers/constants';
import { DrizzleQueryError } from 'drizzle-orm';
import { AppError } from '../helpers/errors';
import { logger } from '../helpers/logger';

const SERVER_ERROR_TEXT: string = getReasonPhrase(HttpStatusCodes.INTERNAL_SERVER_ERROR);
const RETRYABLE_DATABASE_ERRORS: string[] = Object.values(Database.ERROR_CODES);

// NOTE: the Postgres error code of a failed query, read through Drizzle's wrapper
function databaseErrorCode(err: unknown): string | undefined {
  const cause: unknown = err instanceof DrizzleQueryError ? err.cause : err;

  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return undefined;

  const { code } = cause;

  if (typeof code !== 'string') return undefined;

  return code;
}

// Read an HTTP status off an unknown throw without an unsafe cast.
function statusOf(err: unknown): number {
  if (err instanceof AppError) return err.statusCode;

  // NOTE: a lock or statement timeout passes, so the caller may retry
  const isRetryable: boolean = RETRYABLE_DATABASE_ERRORS.includes(databaseErrorCode(err) ?? '');

  if (isRetryable) return HttpStatusCodes.SERVICE_UNAVAILABLE;

  if (typeof err === 'object' && err !== null && 'status' in err) {
    const status: unknown = err.status;
    if (typeof status === 'number') return status;
  }
  return HttpStatusCodes.INTERNAL_SERVER_ERROR;
}

/**
 * A failed query's message and params carry the values it wrote, such as a run's whole output
 * document. Log its query text and the database's own error instead, without the params.
 */
function toLoggable(err: unknown): unknown {
  if (!(err instanceof DrizzleQueryError)) return err;

  const { query, cause } = err;
  const loggable: object = {
    type: DrizzleQueryError.name,
    query,
    ...(cause && {
      cause: {
        type: cause.name,
        message: cause.message,
        code: databaseErrorCode(cause),
        stack: cause.stack,
      },
    }),
  };

  return loggable;
}

// Serialize a caught error onto the response. Client-safe body only — never the stack/detail.
function respondWithError(ctx: Context, err: unknown): void {
  if (err instanceof InputValidationError) {
    const { errors } = err;
    ctx.status = HttpStatusCodes.BAD_REQUEST;
    ctx.body = { description: Array.isArray(errors) ? JSON.stringify(errors) : errors };
    return;
  }

  const responseStatus: number = statusOf(err);
  const isServerError: boolean = responseStatus >= HttpStatusCodes.INTERNAL_SERVER_ERROR;
  const clientMessage: string = err instanceof Error ? err.message : String(err);

  ctx.status = responseStatus;
  // 5xx messages are hidden behind a generic text so internals never leak.
  ctx.body = { description: isServerError ? getReasonPhrase(responseStatus) : clientMessage };

  // Log full internal detail for 5xx only. pino's default `err` serializer expands the
  // error into type/message/stack plus our own `statusCode`/`detail` fields.
  if (isServerError)
    logger.error({ err: toLoggable(err), context: ctx.context }, SERVER_ERROR_TEXT);
}

export function errorHandler(): Middleware {
  return async function (ctx: Context, next: Next): Promise<void> {
    try {
      await next();

      const { status, body } = ctx;

      // The target endpoint was not found...
      if (status === HttpStatusCodes.NOT_FOUND && (body === undefined || body === null))
        ctx.throw(
          status,
          new Error(`The requested endpoint '${ctx.method} ${ctx.path}' does not exist`),
        );
    } catch (err) {
      respondWithError(ctx, err);
    }
  };
}
