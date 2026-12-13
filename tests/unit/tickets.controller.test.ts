import { Recorded, Run, RunReportBody } from '../../src/servers/tickets/tickets.types';
import { TicketsOrchestrator } from '../../src/servers/tickets/tickets.orchestrator';
import { TicketsController } from '../../src/servers/tickets/tickets.controller';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import HttpStatusCodes from 'http-status-codes';
import { buildRun } from '../utils/builders';
import { Context } from 'koa';
import { vi } from 'vitest';

// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({ env: {} }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When a run reports', function () {
  const reportRun = vi.fn();
  const controller: TicketsController = new TicketsController(
    {} as TicketsService,
    { reportRun } as unknown as TicketsOrchestrator,
  );

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should pass the parsed body on and answer the run only', async function () {
    const { id, name, status, attempt }: Run = buildRun({ status: 'succeeded' });
    const recorded: Recorded = { run: { id, name, status, attempt }, changed: true };
    const body: RunReportBody = { status: 'succeeded', result: { artifacts: [] } };
    const ctx = { request: { body } } as unknown as Context;

    reportRun.mockResolvedValue(recorded);

    await controller.reportRun(ctx);

    expect(reportRun).toHaveBeenCalledExactlyOnceWith(ctx, body);
    expect({ status: ctx.status, body: ctx.body }).toEqual({
      status: HttpStatusCodes.OK,
      body: recorded.run,
    });
  });
});
