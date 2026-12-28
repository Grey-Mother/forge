import { RETRYABLE_DATABASE_ERRORS, SERVER_ERROR_TEXT, Common } from '../helpers/constants';
import { databaseErrorCode, toLoggable, AppError } from '../helpers/errors';
import HttpStatusCodes, { getReasonPhrase } from 'http-status-codes';
import { isServerError, isNumber, isObject } from '../helpers/utils';
import { InputValidationError } from 'openapi-validator-middleware';
import { Middleware, Context, Next } from 'koa';
import { logger } from '../helpers/logger';

// NOTE: reads the status off an unknown throw without a cast
function statusOf(err: unknown): number {
  if (err instanceof AppError) return err.statusCode;

  const code: string = databaseErrorCode(err) ?? Common.EMPTY_STRING;
  // NOTE: a lock or statement timeout passes, and so does a deadlock, so the caller may retry
  const isRetryable: boolean = RETRYABLE_DATABASE_ERRORS.includes(code);

  if (isRetryable) return HttpStatusCodes.SERVICE_UNAVAILABLE;

  if (isObject(err) && 'status' in err) {
    const status: unknown = err.status;

    if (isNumber(status)) return status;
  }

  return HttpStatusCodes.INTERNAL_SERVER_ERROR;
}

function fieldsOf(err: unknown): Record<string, unknown> | undefined {
  if (!(err instanceof AppError)) return undefined;

  return err.fields;
}

// NOTE: the body is client-safe: never the stack or the detail
function respondWithError(ctx: Context, err: unknown): void {
  if (err instanceof InputValidationError) {
    const { errors }: InputValidationError = err;

    ctx.status = HttpStatusCodes.BAD_REQUEST;
    ctx.body = { description: Array.isArray(errors) ? JSON.stringify(errors) : errors };
    return;
  }

  const responseStatus: number = statusOf(err);
  const isServer: boolean = isServerError(responseStatus);
  const clientMessage: string = err instanceof Error ? err.message : String(err);

  const fields: Record<string, unknown> | undefined = isServer ? undefined : fieldsOf(err);

  ctx.status = responseStatus;
  // NOTE: a 5xx message is replaced by its reason phrase, and its fields are left out, so internals never leak
  ctx.body = {
    ...fields,
    description: isServer ? getReasonPhrase(responseStatus) : clientMessage,
  };

  // NOTE: pino's err serializer logs the stack, statusCode and detail, for a 5xx only
  if (isServer) logger.error({ err: toLoggable(err), context: ctx.context }, SERVER_ERROR_TEXT);
}

// NOTE: no route set a body, so the endpoint does not exist
function isUnmatched(ctx: Context): boolean {
  const { status, body }: Context = ctx;
  const isMissing: boolean =
    status === HttpStatusCodes.NOT_FOUND && (body === undefined || body === null);

  return isMissing;
}

export function errorHandler(): Middleware {
  return async function (ctx: Context, next: Next): Promise<void> {
    try {
      await next();

      const { status }: Context = ctx;

      if (isUnmatched(ctx))
        ctx.throw(
          status,
          new Error(`The requested endpoint '${ctx.method} ${ctx.path}' does not exist`),
        );
    } catch (err) {
      respondWithError(ctx, err);
    }
  };
}
