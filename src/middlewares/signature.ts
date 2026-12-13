import { Common, GitHub, Headers } from '../helpers/constants';
import { UnauthorizedError } from '../helpers/errors';
import { createHmac, timingSafeEqual } from 'crypto';
import { env } from '../helpers/env';
import { Context, Next } from 'koa';

/**
 * Lets through only a body GitHub signed with GITHUB_WEBHOOK_SECRET: X-Hub-Signature-256 is the
 * HMAC-SHA256 of the raw body. Runs before validation, so unsigned junk is 401, not 400.
 */
export async function signature(ctx: Context, next: Next): Promise<void> {
  if (!isSigned(ctx)) throw new UnauthorizedError('The signature is missing or does not match');

  await next();
}

// NOTE: without a secret nothing is signed: an HMAC with an empty key proves nothing
function isSigned(ctx: Context): boolean {
  const secret: string | undefined = env.GITHUB_WEBHOOK_SECRET;

  if (!secret) return false;

  const sent: Buffer = Buffer.from(ctx.get(Headers.X_HUB_SIGNATURE_256));
  const expected: Buffer = Buffer.from(sign(secret, ctx.request.rawBody ?? Common.EMPTY_STRING));
  // NOTE: timingSafeEqual throws on buffers of different lengths
  const matches: boolean = sent.length === expected.length && timingSafeEqual(sent, expected);

  return matches;
}

function sign(secret: string, body: string): string {
  const hmac: string = createHmac(GitHub.SIGNATURE_ALGORITHM, secret).update(body).digest('hex');
  const signed: string = `${GitHub.SIGNATURE_PREFIX}${hmac}`;

  return signed;
}
