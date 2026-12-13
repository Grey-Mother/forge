import HttpStatusCodes from 'http-status-codes';
import { DrizzleQueryError } from 'drizzle-orm';

/**
 * An error already classified to an HTTP status. Throw these (or the subclasses below)
 * from controllers/services/middleware; the central error handler reads `.statusCode` +
 * `.message` straight onto the response.
 *
 * `message` is client-safe and goes in the response body. `detail` is internal-only (upstream
 * errors, IDs, stack context) — it reaches the logs via pino's `err` serializer, never the client.
 */
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

// ponytail: add 403/etc. when a real case appears.
export class NotFoundError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.NOT_FOUND, message, detail);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.UNAUTHORIZED, message, detail);
  }
}

export class PayloadTooLargeError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.REQUEST_TOO_LONG, message, detail);
  }
}

export class UnsupportedMediaTypeError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.UNSUPPORTED_MEDIA_TYPE, message, detail);
  }
}

export class BadRequestError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.BAD_REQUEST, message, detail);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.CONFLICT, message, detail);
  }
}

// NOTE: the Postgres error code of a failed query, read through Drizzle's wrapper
export function databaseErrorCode(err: unknown): string | undefined {
  const cause: unknown = err instanceof DrizzleQueryError ? err.cause : err;

  if (typeof cause !== 'object' || cause === null || !('code' in cause)) return undefined;

  const { code } = cause;

  if (typeof code !== 'string') return undefined;

  return code;
}

/**
 * A failed query's message and params carry the values it wrote, such as a run's whole output
 * document. Log its query text and the database's own error instead, without the params.
 */
export function toLoggable(err: unknown): unknown {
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
