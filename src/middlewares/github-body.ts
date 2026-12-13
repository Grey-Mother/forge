import { PayloadTooLargeError, UnsupportedMediaTypeError } from '../helpers/errors';
import { Common, GitHub } from '../helpers/constants';
import { Context, Next } from 'koa';

// NOTE: on the hook route: limit before the signature, json after it, both before validate

// NOTE: the body parser takes bodies up to the run report's limit; the hook takes less
export async function limit(ctx: Context, next: Next): Promise<void> {
  const body: string = ctx.request.rawBody ?? Common.EMPTY_STRING;
  const size: number = Buffer.byteLength(body);

  if (isTooLarge(size)) throw new PayloadTooLargeError('The body is over 5 MB');

  await next();
}

// NOTE: GitHub's form-encoded deliveries would parse but never match, so they fail loudly instead
export async function json(ctx: Context, next: Next): Promise<void> {
  if (!ctx.is(Common.JSON_TYPE))
    throw new UnsupportedMediaTypeError('The body must be application/json');

  await next();
}

function isTooLarge(size: number): boolean {
  const tooLarge: boolean = size > GitHub.HOOK_BODY_LIMIT_BYTES;

  return tooLarge;
}
