import { TicketsOrchestrator } from '../../src/servers/tickets/tickets.orchestrator';
import { TicketsController } from '../../src/servers/tickets/tickets.controller';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { RunReport } from '../../src/servers/tickets/tickets.types';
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

  async function reportOf(body: Record<string, unknown>): Promise<RunReport> {
    const ctx = { request: { body } } as unknown as Context;

    await controller.reportRun(ctx);

    const [[, report]] = reportRun.mock.calls;

    return report;
  }

  beforeEach(function () {
    vi.resetAllMocks();
    reportRun.mockResolvedValue({ run: buildRun(), changed: true });
  });

  it('should send a running report with nothing else', async function () {
    const expected: RunReport = { status: 'running' };

    expect(await reportOf({ status: 'running', error: 'ignored' })).toEqual(expected);
  });

  it('should keep the error of a failed run as its reason, cut to 2,000 characters', async function () {
    const body: Record<string, unknown> = { status: 'failed', error: 'e'.repeat(3_000) };
    const expected: RunReport = { status: 'failed', output: body, reason: 'e'.repeat(2_000) };

    expect(await reportOf(body)).toEqual(expected);
  });

  it('should give a succeeded run no reason, even with an error', async function () {
    const body: Record<string, unknown> = { status: 'succeeded', error: 'a warning' };
    const expected: RunReport = { status: 'succeeded', output: body };

    expect(await reportOf(body)).toEqual(expected);
  });

  it('should drop U+0000 from the output document and the reason', async function () {
    const body: Record<string, unknown> = {
      status: 'incomplete',
      error: 'stopped\u0000',
      result: { 'log\u0000': ['a\u0000b'] },
    };
    const expected: RunReport = {
      status: 'incomplete',
      output: { status: 'incomplete', error: 'stopped', result: { log: ['ab'] } },
      reason: 'stopped',
    };

    expect(await reportOf(body)).toEqual(expected);
  });
});
