import { WebhookSecret } from '../../src/integrations/github/github.types';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { GitHub, Headers } from '../../src/helpers/constants';
import { UnauthorizedError } from '../../src/helpers/errors';
import { signature } from '../../src/middlewares/signature';
import { sign } from '../utils/hooks';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

describe('signature', function () {
  const secret: string = 'a-webhook-secret';
  const body: string = '{"action":"closed"}';
  const next: Mock = vi.fn();
  const rejected: UnauthorizedError = new UnauthorizedError(
    'The signature is missing or does not match',
  );

  // NOTE: the webhook secrets of forge's Apps, as GitHubApps answers them
  let secrets: WebhookSecret[];

  async function run(sent?: string): Promise<Context> {
    const headers: Record<string, string> = sent ? { [Headers.X_HUB_SIGNATURE_256]: sent } : {};
    const github: GitHubApps = { webhookSecrets: () => secrets } as unknown as GitHubApps;
    const ctx: Context = {
      get: (name: string): string => headers[name] ?? '',
      request: { rawBody: body },
      state: {},
    } as unknown as Context;

    await signature(github)(ctx, next);

    return ctx;
  }

  beforeEach(function () {
    vi.resetAllMocks();

    secrets = [{ secret, organizations: ['grey-mother'] }];
  });

  it('should let through a body signed with the secret, for the organizations of its App', async function () {
    const ctx: Context = await run(sign(body, secret));

    expect(next).toHaveBeenCalledOnce();
    expect(ctx.state.signedFor).toEqual(['grey-mother']);
  });

  it("should let through a body signed with another App's secret, for that App's organizations only", async function () {
    secrets = [
      { secret, organizations: ['grey-mother'] },
      { secret: 'the-second-secret', organizations: ['acme', 'acme-labs'] },
    ];

    const ctx: Context = await run(sign(body, 'the-second-secret'));

    expect(next).toHaveBeenCalledOnce();
    expect(ctx.state.signedFor).toEqual(['acme', 'acme-labs']);
  });

  it.each([
    { name: 'a missing signature', sent: () => undefined },
    { name: 'a signature with another secret', sent: () => sign(body, 'another-secret') },
    { name: 'a signature of the wrong length', sent: () => `${GitHub.SIGNATURE_PREFIX}abc` },
    {
      name: 'a signature without its prefix',
      sent: () => sign(body, secret).slice(GitHub.SIGNATURE_PREFIX.length),
    },
  ])('should reject $name with 401', async function ({ sent }) {
    await expect(run(sent())).rejects.toEqual(rejected);

    expect(next).not.toHaveBeenCalled();
  });

  it('should reject every request with 401 while no App has a secret', async function () {
    secrets = [];

    // NOTE: signed with an empty key, which would match if an empty secret were used
    await expect(run(sign(body, ''))).rejects.toEqual(rejected);

    expect(next).not.toHaveBeenCalled();
  });
});
