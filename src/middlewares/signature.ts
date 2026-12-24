import { WebhookSecret } from '../integrations/github/github.types';
import { GitHubApps } from '../integrations/github/github.apps';
import { Headers, Common, GitHub } from '../helpers/constants';
import { UnauthorizedError } from '../helpers/errors';
import { timingSafeEqual, createHmac } from 'crypto';
import { Middleware, Context, Next } from 'koa';
import { isEmpty } from '../helpers/utils';

declare module 'koa' {
  interface DefaultState {
    // NOTE: the organizations whose GitHub App signed the webhook delivery; set by the signature middleware
    signedFor?: string[];
  }
}

// NOTE: only a raw body GitHub signed (HMAC-SHA256, X-Hub-Signature-256) with the webhook secret of one of forge's Apps
export function signature(github: GitHubApps): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const organizations: string[] = signedFor(ctx, github.webhookSecrets());

    if (isEmpty(organizations))
      throw new UnauthorizedError('The signature is missing or does not match');

    ctx.state.signedFor = organizations;

    await next();
  };
}

// NOTE: every secret is tried, so no header of the delivery chooses which one proves it; none without a secret
function signedFor(ctx: Context, secrets: WebhookSecret[]): string[] {
  const header: string = ctx.get(Headers.X_HUB_SIGNATURE_256);
  const body: string = ctx.request.rawBody ?? Common.EMPTY_STRING;
  const organizations: string[] = secrets
    .filter(({ secret }) => matches(header, sign(secret, body)))
    .flatMap((signed) => signed.organizations);

  return organizations;
}

function matches(header: string, signature: string): boolean {
  const sent: Buffer = Buffer.from(header);
  const expected: Buffer = Buffer.from(signature);
  // NOTE: timingSafeEqual throws on buffers of different lengths
  const same: boolean = sent.length === expected.length && timingSafeEqual(sent, expected);

  return same;
}

function sign(secret: string, body: string): string {
  const hmac: string = createHmac(GitHub.SIGNATURE_ALGORITHM, secret)
    .update(body)
    .digest(GitHub.SIGNATURE_ENCODING);

  const signed: string = `${GitHub.SIGNATURE_PREFIX}${hmac}`;

  return signed;
}
