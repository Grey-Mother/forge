import { bearerAuth } from '../../src/middlewares/bearer-auth';
import { UnauthorizedError } from '../../src/helpers/errors';
import { Context } from 'koa';
import { vi } from 'vitest';

describe('When checking the bearer token', function () {
  const token: string = 'local-state-api-token';
  const middleware = bearerAuth(token);
  const next = vi.fn();

  function contextWith(authorization?: string): Context {
    return { get: () => authorization ?? '' } as unknown as Context;
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should go on with the right token', async function () {
    await middleware(contextWith(`Bearer ${token}`), next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a missing header', undefined],
    ['a wrong token', 'Bearer wrong-token'],
    ['a token of another length', `Bearer ${token}-and-more`],
    ['the token without the Bearer scheme', token],
    ['another scheme', `Basic ${token}`],
  ])('should reject %s with 401', async function (_label, authorization) {
    await expect(middleware(contextWith(authorization), next)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );

    expect(next).not.toHaveBeenCalled();
  });
});
