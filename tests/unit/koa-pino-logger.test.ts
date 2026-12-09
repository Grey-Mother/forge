import { koaPinoLogger } from '../../src/middlewares/koa-pino-logger';
import { logger } from '../../src/helpers/logger';
import type {} from 'koa-bodyparser'; // types ctx.request.body
import { Context } from 'koa';
import { vi } from 'vitest';

vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When logging an inbound request', function () {
  const middleware = koaPinoLogger();
  const requestBody = { status: 'succeeded', result: { plan_md: '## Goal' } };
  const responseBody = { id: 'run-1', status: 'succeeded' };

  function contextFor(path: string): Context {
    return {
      path,
      originalUrl: path,
      context: {},
      query: {},
      request: { method: 'PATCH', querystring: '', headers: {}, body: requestBody },
      response: { status: 200, headers: {}, body: responseBody },
    } as unknown as Context;
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should log the bodies of a ticket request', async function () {
    await middleware(contextFor('/v1/tickets/ticket-1'), vi.fn());

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ body: requestBody }),
        response: expect.objectContaining({ body: responseBody }),
      }),
      expect.any(String),
    );
  });

  it.each(['/v1/tickets/ticket-1/runs/run-1', '/v1/tickets/ticket-1/runs/run-1/input'])(
    'should leave the bodies of %s out',
    async function (path) {
      await middleware(contextFor(path), vi.fn());

      const [[log]] = vi.mocked(logger.info).mock.calls as unknown as [[Record<string, object>]];

      expect(log.request).not.toHaveProperty('body');
      expect(log.response).not.toHaveProperty('body');
    },
  );
});
