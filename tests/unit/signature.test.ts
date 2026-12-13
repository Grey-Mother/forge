import { UnauthorizedError } from '../../src/helpers/errors';
import { signature } from '../../src/middlewares/signature';
import { Headers } from '../../src/helpers/constants';
import { createHmac } from 'crypto';
import { Context } from 'koa';
import { vi } from 'vitest';

const env: Record<string, string | undefined> = vi.hoisted(() => ({
  GITHUB_WEBHOOK_SECRET: undefined,
}));

// NOTE: the running app always has a secret, so a missing one is only reachable here
vi.mock('../../src/helpers/env', () => ({ env }));

describe('signature', function () {
  const secret: string = 'a-webhook-secret';
  const body: string = '{"action":"closed"}';
  const next = vi.fn();
  const rejected: UnauthorizedError = new UnauthorizedError(
    'The signature is missing or does not match',
  );

  function signed(key: string): string {
    const hmac: string = createHmac('sha256', key).update(body).digest('hex');

    return `sha256=${hmac}`;
  }

  async function run(sent?: string): Promise<void> {
    const headers: Record<string, string> = sent ? { [Headers.X_HUB_SIGNATURE_256]: sent } : {};
    const ctx = {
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
    await run(signed(secret));

    expect(next).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'a missing signature', sent: () => undefined },
    { name: 'a signature with another secret', sent: () => signed('another-secret') },
    { name: 'a signature of the wrong length', sent: () => 'sha256=abc' },
    { name: 'a signature without its prefix', sent: () => signed(secret).slice(7) },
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
    await expect(run(signed(''))).rejects.toEqual(rejected);

    expect(next).not.toHaveBeenCalled();
  });
});
