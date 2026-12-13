import { Recorded, RunReport, StationRecord } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { TicketsOrchestrator } from '../../src/servers/tickets/tickets.orchestrator';
import { TicketsController } from '../../src/servers/tickets/tickets.controller';
import { buildArtifact, buildArtifactInput, buildRun } from '../utils/builders';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { BadRequestError } from '../../src/helpers/errors';
import HttpStatusCodes from 'http-status-codes';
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
    reportRun.mockResolvedValue({ run: buildRun(), changed: true, artifacts: [] });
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

  describe('with result.artifacts', function () {
    let item: CreateArtifactInput;

    beforeEach(function () {
      item = buildArtifactInput();
    });

    it('should pass the artifacts of an ended report on, and keep them in the output', async function () {
      const body: Record<string, unknown> = { status: 'succeeded', result: { artifacts: [item] } };
      const expected: RunReport = { status: 'succeeded', output: body, artifacts: [item] };

      expect(await reportOf(body)).toEqual(expected);
    });

    it('should pass an empty list of an ended report on', async function () {
      const body: Record<string, unknown> = { status: 'failed', result: { artifacts: [] } };
      const expected: RunReport = { status: 'failed', output: body, artifacts: [] };

      expect(await reportOf(body)).toEqual(expected);
    });

    it.each([
      { name: 'a result without artifacts', result: { title: 'Plan' } },
      { name: 'a result that is not an object', result: 'Plan' },
      { name: 'a result that is a list', result: ['Plan'] },
    ])('should read no artifacts from $name', async function ({ result }) {
      const body: Record<string, unknown> = { status: 'succeeded', result };
      const expected: RunReport = { status: 'succeeded', output: body };

      expect(await reportOf(body)).toEqual(expected);
    });

    it.each([
      { name: 'an empty list', count: 0 },
      { name: 'one artifact', count: 1 },
    ])('should refuse a running report with $name, and record nothing', async function ({ count }) {
      const artifacts: CreateArtifactInput[] = [item].slice(0, count);
      const body: Record<string, unknown> = { status: 'running', result: { artifacts } };
      const expected: BadRequestError = new BadRequestError(
        'A running report cannot have result.artifacts',
      );

      await expect(reportOf(body)).rejects.toEqual(expected);
      expect(reportRun).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'an item of an unknown type', artifacts: [{ type: 'archive', name: 'Plan' }] },
      { name: 'artifacts that are not a list', artifacts: 'Plan' },
    ])('should refuse a report with $name, and record nothing', async function ({ artifacts }) {
      const body: Record<string, unknown> = { status: 'succeeded', result: { artifacts } };
      const expected: BadRequestError = new BadRequestError('result.artifacts is not valid');

      await expect(reportOf(body)).rejects.toEqual(expected);
      expect(reportRun).not.toHaveBeenCalled();
    });

    it('should answer the run with the artifacts the report saved', async function () {
      const { id, name, status, attempt }: StationRecord = buildRun({ status: 'succeeded' });
      const run: StationRecord = { id, name, status, attempt };
      const artifact: Artifact = buildArtifact(item);
      const recorded: Recorded = { run, changed: true, artifacts: [artifact] };
      const body: Record<string, unknown> = { status: 'succeeded', result: { artifacts: [item] } };
      const ctx = { request: { body } } as unknown as Context;
      reportRun.mockResolvedValue(recorded);

      await controller.reportRun(ctx);

      expect({ status: ctx.status, body: ctx.body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...run, artifacts: [artifact] },
      });
    });
  });
});
