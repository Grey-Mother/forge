import { errorHandler } from '../../src/middlewares/error-handler';
import { ConflictError, AppError } from '../../src/helpers/errors';
import { RequestContext } from '../../src/middlewares/context';
import { Headers } from '../../src/helpers/constants';
import { logger } from '../../src/helpers/logger';
import HttpStatusCodes from 'http-status-codes';
import { DrizzleQueryError } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { Context } from 'koa';
import { vi } from 'vitest';

vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

interface Response {
  status: number;
  body: unknown;
}

describe('When a request fails', function () {
  const middleware = errorHandler();
  const context: RequestContext = { [Headers.X_REQUEST_ID]: randomUUID() };
  const query: string = 'update "runs" set "output" = $1 where "runs"."id" = $2';
  const output: Record<string, unknown> = { summary: 'a secret the agent wrote' };

  // NOTE: a Postgres error as pg throws it
  function databaseError(code: string, message: string): Error {
    const err: Error & { code?: string } = new Error(message);

    err.code = code;

    return err;
  }

  async function respond(err: unknown): Promise<Response> {
    const ctx = { context, method: 'PATCH', path: '/' } as unknown as Context;

    await middleware(ctx, vi.fn().mockRejectedValue(err));

    return { status: ctx.status, body: ctx.body };
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should log a failed query without its params, and answer 500', async function () {
    const cause: Error = databaseError('22P05', 'unsupported Unicode escape sequence');
    const err: DrizzleQueryError = new DrizzleQueryError(query, [output, randomUUID()], cause);
    const expected: Response = {
      status: HttpStatusCodes.INTERNAL_SERVER_ERROR,
      body: { description: 'Internal Server Error' },
    };

    const response: Response = await respond(err);

    expect(response).toEqual(expected);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      {
        err: {
          type: 'DrizzleQueryError',
          query,
          cause: {
            type: 'Error',
            message: cause.message,
            code: '22P05',
            stack: cause.stack,
          },
        },
        context,
      },
      'Internal Server Error',
    );
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('a secret');
  });

  it.each([
    { name: 'a lock timeout', code: '55P03', message: 'canceling statement due to lock timeout' },
    {
      name: 'a statement timeout',
      code: '57014',
      message: 'canceling statement due to statement timeout',
    },
    { name: 'a deadlock', code: '40P01', message: 'deadlock detected' },
  ])('should answer $name with 503', async function ({ code, message }) {
    const err: DrizzleQueryError = new DrizzleQueryError(query, [], databaseError(code, message));
    const expected: Response = {
      status: HttpStatusCodes.SERVICE_UNAVAILABLE,
      body: { description: 'Service Unavailable' },
    };

    const response: Response = await respond(err);

    expect(response).toEqual(expected);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });

  it('should answer a 4xx with its fields next to the description', async function () {
    const fields: Record<string, unknown> = { unfinished: [{ key: 'GM-6' }] };
    const err: ConflictError = new ConflictError('It waits for others', undefined, fields);
    const expected: Response = {
      status: HttpStatusCodes.CONFLICT,
      body: { description: 'It waits for others', ...fields },
    };

    const response: Response = await respond(err);

    expect(response).toEqual(expected);
  });

  it('should leave the fields of a 5xx out of the answer', async function () {
    const status: number = HttpStatusCodes.INTERNAL_SERVER_ERROR;
    const err: AppError = new AppError(status, 'It broke', undefined, { secret: randomUUID() });
    const expected: Response = { status, body: { description: 'Internal Server Error' } };

    const response: Response = await respond(err);

    expect(response).toEqual(expected);
  });

  it('should answer another database error with 500', async function () {
    const err: DrizzleQueryError = new DrizzleQueryError(
      query,
      [],
      databaseError('23505', 'duplicate key value violates unique constraint'),
    );

    const { status }: Response = await respond(err);

    expect(status).toBe(HttpStatusCodes.INTERNAL_SERVER_ERROR);
  });
});
