import { UnsupportedMediaTypeError } from '../helpers/errors';
import { Common } from '../helpers/constants';
import { Context, Next } from 'koa';

// NOTE: GitHub's form-encoded deliveries would parse but never match, so they fail loudly instead
export async function json(ctx: Context, next: Next): Promise<void> {
  if (!ctx.is(Common.JSON_TYPE))
    throw new UnsupportedMediaTypeError('The body must be application/json');

  await next();
}
