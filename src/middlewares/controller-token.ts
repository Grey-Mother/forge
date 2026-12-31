import { Headers, Tokens } from '../helpers/constants';
import { UnauthorizedError } from '../helpers/errors';
import { isSameSecret } from '../helpers/secrets';
import { Middleware, Context, Next } from 'koa';
import { env } from '../helpers/env';

// NOTE: forge-controller has no session: it proves itself with the secret both have
export function controllerToken(): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    if (!isController(ctx))
      throw new UnauthorizedError('The controller token is missing or does not match');

    await next();
  };
}

function isController(ctx: Context): boolean {
  const token: string | undefined = env.CONTROLLER_TOKEN;

  if (!token) return false;

  const header: string = ctx.get(Headers.AUTHORIZATION);
  const expected: string = `${Tokens.SCHEME}${token}`;
  const isSame: boolean = isSameSecret(header, expected);

  return isSame;
}
