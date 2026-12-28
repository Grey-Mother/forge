import HttpStatusCodes from 'http-status-codes';
import { DrizzleQueryError } from 'drizzle-orm';
import { isObject, isString } from './utils';

// NOTE: message goes in the response body, and so do fields, next to it and only for a 4xx; detail only reaches the logs, never the client
export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly detail?: string,
    readonly fields?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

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

export class ForbiddenError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.FORBIDDEN, message, detail);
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
  constructor(message: string, detail?: string, fields?: Record<string, unknown>) {
    super(HttpStatusCodes.CONFLICT, message, detail, fields);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message: string, detail?: string) {
    super(HttpStatusCodes.SERVICE_UNAVAILABLE, message, detail);
  }
}

// NOTE: an answer of forge's own API to an MCP tool that is not a success; its message is safe to show the caller
export class ForgeRefusal extends Error {}

// NOTE: a write that forge's own API never answered, such as after a timeout: it may have been done all the same
export class ForgeUnanswered extends ForgeRefusal {}

// NOTE: the Postgres error code of a failed query, read through Drizzle's wrapper
export function databaseErrorCode(err: unknown): string | undefined {
  const cause: unknown = err instanceof DrizzleQueryError ? err.cause : err;

  if (!isObject(cause) || !('code' in cause)) return undefined;

  const { code }: { code: unknown } = cause;

  if (!isString(code)) return undefined;

  return code;
}

// NOTE: a failed query's params carry the values it wrote, so only its text and cause are logged
export function toLoggable(err: unknown): unknown {
  if (!(err instanceof DrizzleQueryError)) return err;

  const { query, cause }: DrizzleQueryError = err;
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
