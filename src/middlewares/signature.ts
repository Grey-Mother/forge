import { Headers, Common, GitHub } from '../helpers/constants';
import { UnauthorizedError } from '../helpers/errors';
import { timingSafeEqual, createHmac } from 'crypto';
import { env } from '../helpers/env';
import { Context, Next } from 'koa';

// NOTE: only a raw body GitHub signed (HMAC-SHA256, X-Hub-Signature-256) with GITHUB_WEBHOOK_SECRET
export async function signature(ctx: Context, next: Next): Promise<void> {
  if (!isSigned(ctx)) throw new UnauthorizedError('The signature is missing or does not match');

  await next();
}

// NOTE: without a secret nothing is signed: an HMAC with an empty key proves nothing
function isSigned(ctx: Context): boolean {
  const secret: string | undefined = env.GITHUB_WEBHOOK_SECRET;

  if (!secret) return false;

  const header: string = ctx.get(Headers.X_HUB_SIGNATURE_256);
  const body: string = ctx.request.rawBody ?? Common.EMPTY_STRING;
  const signature: string = sign(secret, body);
  const sent: Buffer = Buffer.from(header);
  const expected: Buffer = Buffer.from(signature);
  // NOTE: timingSafeEqual throws on buffers of different lengths
  const matches: boolean = sent.length === expected.length && timingSafeEqual(sent, expected);

  return matches;
}

function sign(secret: string, body: string): string {
  const hmac: string = createHmac(GitHub.SIGNATURE_ALGORITHM, secret)
    .update(body)
    .digest(GitHub.SIGNATURE_ENCODING);

  const signed: string = `${GitHub.SIGNATURE_PREFIX}${hmac}`;

  return signed;
}
