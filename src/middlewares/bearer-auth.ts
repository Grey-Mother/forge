import { UnauthorizedError } from '../helpers/errors';
import { Headers } from '../helpers/constants';
import { Context, Middleware, Next } from 'koa';
import { timingSafeEqual } from 'node:crypto';

/** Accepts only `Authorization: Bearer <token>`, compared in constant time. */
export function bearerAuth(token: string): Middleware {
  const expected: Buffer = Buffer.from(`Bearer ${token}`);

  return async (ctx: Context, next: Next): Promise<void> => {
    const given: Buffer = Buffer.from(ctx.get(Headers.AUTHORIZATION));

    if (given.length !== expected.length || !timingSafeEqual(given, expected))
      throw new UnauthorizedError('Missing or invalid bearer token');

    await next();
  };
}
