import { UnsupportedMediaTypeError } from '../helpers/errors';
import { Common } from '../helpers/constants';
import { Context, Next } from 'koa';

// NOTE: a form-encoded body would parse but never fit, such as GitHub's deliveries, so it fails loudly instead
export async function json(ctx: Context, next: Next): Promise<void> {
  if (!ctx.is(Common.JSON_TYPE))
    throw new UnsupportedMediaTypeError('The body must be application/json');

  await next();
}
