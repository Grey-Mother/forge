import { GitHub, Headers } from '../../src/helpers/constants';
import { UnauthorizedError } from '../../src/helpers/errors';
import { signature } from '../../src/middlewares/signature';
import { sign } from '../utils/hooks';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

const env: Record<string, string | undefined> = vi.hoisted(() => ({
  GITHUB_WEBHOOK_SECRET: undefined,
}));

// NOTE: the running app always has a secret, so a missing one is only reachable here
vi.mock('../../src/helpers/env', () => ({ env }));

describe('signature', function () {
  const secret: string = 'a-webhook-secret';
  const body: string = '{"action":"closed"}';
  const next: Mock = vi.fn();
  const rejected: UnauthorizedError = new UnauthorizedError(
    'The signature is missing or does not match',
  );

  async function run(sent?: string): Promise<void> {
    const headers: Record<string, string> = sent ? { [Headers.X_HUB_SIGNATURE_256]: sent } : {};
    const ctx: Context = {
      get: (name: string): string => headers[name] ?? '',
      request: { rawBody: body },
    } as unknown as Context;

    await signature(ctx, next);
  }

  beforeEach(function () {
    vi.resetAllMocks();

    env.GITHUB_WEBHOOK_SECRET = secret;
  });

  it('should let through a body signed with the secret', async function () {
    await run(sign(body, secret));

    expect(next).toHaveBeenCalledOnce();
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

  it.each([
    { name: 'unset', value: undefined },
    { name: 'empty', value: '' },
  ])('should reject every request with 401 while the secret is $name', async function ({ value }) {
    env.GITHUB_WEBHOOK_SECRET = value;

    // NOTE: signed with an empty key, which would match if the empty secret were used
    await expect(run(sign(body, ''))).rejects.toEqual(rejected);

    expect(next).not.toHaveBeenCalled();
  });
});
