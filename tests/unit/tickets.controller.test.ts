import { Recorded, RunReportBody, RunResource } from '../../src/servers/tickets/tickets.types';
import { TicketsController } from '../../src/servers/tickets/tickets.controller';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { buildPipeline } from '../utils/builders';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID } from 'crypto';
import { Context } from 'koa';
import { vi } from 'vitest';

// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({ env: {} }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe("When getting a ticket's pipeline", function () {
  it('should answer what the service returns', async function () {
    const pipeline: Pipeline = buildPipeline();
    const getPipeline = vi.fn().mockResolvedValue(pipeline);
    const controller: TicketsController = new TicketsController({
      getPipeline,
    } as unknown as TicketsService);

    const ctx = { params: { id: randomUUID() } } as unknown as Context;

    await controller.getPipeline(ctx);

    expect(getPipeline).toHaveBeenCalledExactlyOnceWith(ctx);
    expect({ status: ctx.status, body: ctx.body }).toEqual({
      status: HttpStatusCodes.OK,
      body: pipeline,
    });
  });
});

describe('When a run reports', function () {
  const reportRun = vi.fn();
  const controller: TicketsController = new TicketsController({
    reportRun,
  } as unknown as TicketsService);

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should pass the parsed body on and answer the run only', async function () {
    const now: string = new Date().toISOString();
    const body: RunReportBody = { status: 'succeeded', result: { artifacts: [] } };
    const run: RunResource = {
      id: randomUUID(),
      ticket_id: randomUUID(),
      name: 'plan',
      attempt: 1,
      status: 'succeeded',
      result: { artifacts: [] },
      created: now,
      modified: now,
    };
    const recorded: Recorded = { run, changed: true };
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
