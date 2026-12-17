import { koaPinoLogger } from '../../src/middlewares/koa-pino-logger';
import type {} from 'koa-bodyparser'; // types ctx.request.body
import { logger } from '../../src/helpers/logger';
import { randomUUID } from 'crypto';
import { Context } from 'koa';
import { vi } from 'vitest';

vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When logging an inbound request', function () {
  const middleware = koaPinoLogger();
  const requestBody: Record<string, unknown> = {
    status: 'succeeded',
    result: { plan_md: '## Goal' },
  };
  const responseBody: Record<string, unknown> = { id: randomUUID(), status: 'succeeded' };

  // NOTE: a request the router matched to `route`, or matched to no route
  function contextFor(path: string, route?: string): Context {
    const ctx = {
      path,
      originalUrl: path,
      _matchedRoute: route,
      context: {},
      query: {},
      request: { method: 'PATCH', querystring: '', headers: {}, body: requestBody },
      response: { status: 200, headers: {}, body: responseBody },
    };

    return ctx as unknown as Context;
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should log the bodies of a ticket request', async function () {
    await middleware(contextFor(`/v1/tickets/${randomUUID()}`, '/v1/tickets/:id'), vi.fn());

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ body: requestBody }),
        response: expect.objectContaining({ body: responseBody }),
      }),
      expect.any(String),
    );
  });

  it.each([
    { name: 'a run report', path: '/v1/tickets/1/runs/2', route: '/v1/tickets/:id/runs/:run_id' },
    {
      name: 'run instructions',
      path: '/v1/tickets/1/runs/2/instructions',
      route: '/v1/tickets/:id/runs/:run_id/instructions',
    },
    {
      name: 'a run report in other letters',
      path: '/V1/TICKETS/1/RUNS/2',
      route: '/v1/tickets/:id/runs/:run_id',
    },
    { name: 'a GitHub hook delivery', path: '/v1/hooks/github', route: '/v1/hooks/github' },
    { name: 'an invite', path: '/v1/users', route: '/v1/users' },
    { name: 'a request refused before its route is known', path: '/v1/users', route: undefined },
    { name: 'the pipeline', path: '/v1/pipeline', route: '/v1/pipeline' },
    {
      name: 'a run report with a trailing slash',
      path: '/v1/tickets/1/runs/2/',
      route: '/v1/tickets/:id/runs/:run_id',
    },
  ])('should leave the bodies of $name out', async function ({ path, route }) {
    await middleware(contextFor(path, route), vi.fn());

    const [[log]] = vi.mocked(logger.info).mock.calls as unknown as [[Record<string, object>]];

    expect(log.request).not.toHaveProperty('body');
    expect(log.response).not.toHaveProperty('body');
  });

  it("should leave the one-time code of a sign-in's callback out", async function () {
    const route: string = '/v1/auth/callback';
    const ctx: Context = contextFor(`${route}?code=one-time`, route);

    Object.assign(ctx.request, { querystring: 'code=one-time' });
    ctx.query = { code: 'one-time' };
    await middleware(ctx, vi.fn());

    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain('one-time');
  });
});
