import { rejectedReportLogger } from '../../src/middlewares/rejected-report-logger';
import { InputValidationError } from 'openapi-validator-middleware';
import { logger } from '../../src/helpers/logger';
import { Context } from 'koa';
import { vi } from 'vitest';

vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When a run report is rejected', function () {
  const middleware = rejectedReportLogger();
  const ctx = {
    params: { id: 'ticket-1', run_id: 'run-1' },
    context: { 'x-request-id': 'request-1' },
  } as unknown as Context;

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should warn with the ticket and run when the contract rejects it', async function () {
    const err = new InputValidationError(['body/result.reviews[0].verdict should be ...']);

    await expect(middleware(ctx, vi.fn().mockRejectedValue(err))).rejects.toBe(err);

    expect(logger.warn).toHaveBeenCalledWith(
      { err, context: ctx.context, ticket_id: 'ticket-1', run_id: 'run-1' },
      expect.any(String),
    );
  });

  it('should pass other errors on without a warning', async function () {
    const err: Error = new Error('connection lost');

    await expect(middleware(ctx, vi.fn().mockRejectedValue(err))).rejects.toBe(err);

    expect(logger.warn).not.toHaveBeenCalled();
  });
});
