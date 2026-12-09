import { CreateTicketInput, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { BadRequestError, ConflictError, NotFoundError } from '../../src/helpers/errors';
import { TicketsOrchestrator } from '../../src/servers/tickets/tickets.orchestrator';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { buildRun, buildTicket } from '../utils/builders';
import { Headers } from '../../src/helpers/constants';
import { logger } from '../../src/helpers/logger';
import { RequestContext } from '../../src/middlewares/context';
import { vi } from 'vitest';

const SWEEP_INTERVAL: number = 60_000;
const REQUESTED_TIMEOUT: number = 900_000;
const RUNNING_TIMEOUT: number = 3_600_000;

// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({
  env: {
    RUN_SWEEP_INTERVAL: 60_000,
    RUN_REQUESTED_TIMEOUT: 900_000,
    RUN_RUNNING_TIMEOUT: 3_600_000,
  },
}));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('TicketsOrchestrator', function () {
  const context: RequestContext = { [Headers.X_REQUEST_ID]: 'request-1' };

  // A model whose transaction runs the work with itself; each test sets what it reads.
  const model = {
    transaction: vi.fn(),
    create: vi.fn(),
    getById: vi.fn(),
    updateState: vi.fn(),
    createRun: vi.fn(),
    updateRun: vi.fn(),
    createGate: vi.fn(),
    listOverdueRuns: vi.fn(),
  };
  const publishStationRequested = vi.fn();
  const orchestrator: TicketsOrchestrator = new TicketsOrchestrator(
    model as unknown as TicketsModel,
    { publishStationRequested } as unknown as TicketsService,
  );

  // The ticket as the model reads it: first before the change, then after it.
  function reads(before: Ticket, after: Ticket = before): void {
    model.getById.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
  }

  beforeEach(function () {
    vi.resetAllMocks();
    model.transaction.mockImplementation((work) => work(model));
    model.createRun.mockImplementation(async (_ticketId, name, attempt) =>
      buildRun({ name, attempt }),
    );
    model.updateRun.mockImplementation(async (id, { status }) => ({ id, status }));
  });

  describe('When creating a ticket', function () {
    const input: CreateTicketInput = {
      title: 'Remove the legacy checkout flag',
      description: 'The flag has been fully rolled out since March.',
      origin: 'api',
      repositories: ['Grey-Mother/forge'],
      dod: ['The flag is removed'],
    };

    it('should request plan and publish station.requested for the saved run', async function () {
      const saved: Ticket = buildTicket({ status: 'ready', station: 'intake' });
      const run: StationRecord = buildRun({ name: 'plan', attempt: 1 });
      const started: Ticket = { ...saved, status: 'in_progress', station: 'plan', stations: [run] };
      model.create.mockResolvedValue(saved);
      model.createRun.mockResolvedValue(run);
      model.getById.mockResolvedValue(started);

      const ticket: Ticket = await orchestrator.create(context, input, 'user-1');

      expect(ticket).toEqual(started);
      expect(model.create).toHaveBeenCalledWith(input, 'user-1');
      expect(model.updateState).toHaveBeenCalledWith(saved.id, {
        status: 'in_progress',
        station: 'plan',
      });
      expect(model.createRun).toHaveBeenCalledWith(saved.id, 'plan', 1);
      expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(context, {
        run_id: run.id,
        ticket_id: saved.id,
        ticket_key: saved.key,
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: saved.repositories,
      });
    });

    it('should return the ticket when the publish fails', async function () {
      const saved: Ticket = buildTicket({ status: 'ready', station: 'intake' });
      model.create.mockResolvedValue(saved);
      model.getById.mockResolvedValue(saved);
      publishStationRequested.mockRejectedValue(new Error('broker unavailable'));

      await expect(orchestrator.create(context, input, 'user-1')).resolves.toEqual(saved);
    });

    it('should publish nothing when the transaction fails', async function () {
      const err: Error = new Error('connection lost');
      model.create.mockResolvedValue(buildTicket({ status: 'ready', station: 'intake' }));
      model.createRun.mockRejectedValue(err);

      await expect(orchestrator.create(context, input, 'user-1')).rejects.toBe(err);

      expect(publishStationRequested).not.toHaveBeenCalled();
    });
  });

  describe('When a run reports', function () {
    it('should move a requested run to running and nothing else', async function () {
      const run: StationRecord = buildRun({ status: 'requested' });
      const ticket: Ticket = buildTicket({ stations: [run] });
      reads(ticket);

      const updated: StationRecord = await orchestrator.reportRun(context, ticket.id, run.id, {
        status: 'running',
      });

      expect(updated).toEqual({ id: run.id, status: 'running' });
      expect(model.updateRun).toHaveBeenCalledWith(run.id, { status: 'running' });
      expect(model.updateState).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it.each([
      ['the same status again', 'running', 'in_progress'],
      ['a run that already succeeded', 'succeeded', 'in_progress'],
      ['a run that already failed', 'failed', 'in_progress'],
      ['a cancelled ticket', 'requested', 'cancelled'],
    ] as const)('should change nothing for %s', async function (_label, runStatus, ticketStatus) {
      const run: StationRecord = buildRun({ status: runStatus });
      const ticket: Ticket = buildTicket({ status: ticketStatus, stations: [run] });
      reads(ticket);

      const result: StationRecord = await orchestrator.reportRun(context, ticket.id, run.id, {
        status: runStatus === 'running' ? 'running' : 'failed',
      });

      expect(result).toEqual(run);
      expect(model.updateRun).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it('should answer not found for a run the ticket does not have', async function () {
      const ticket: Ticket = buildTicket({ stations: [buildRun()] });
      reads(ticket);

      await expect(
        orchestrator.reportRun(context, ticket.id, 'other-run', { status: 'running' }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('should store the output and request the next station when a run succeeds', async function () {
      const run: StationRecord = buildRun({ name: 'build', status: 'running' });
      const ticket: Ticket = buildTicket({
        station: 'build',
        risk: { level: 'R1' },
        stations: [run],
      });
      const output = { status: 'succeeded', result: { pull_requests: [] } };
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, run.id, { status: 'succeeded', output });

      expect(model.updateRun).toHaveBeenCalledWith(run.id, { status: 'succeeded', output });
      expect(model.updateState).toHaveBeenCalledWith(ticket.id, {
        status: 'in_progress',
        station: 'review',
      });
      expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'review', 1);
      expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(
        context,
        expect.objectContaining({ station: 'review', agent_type: 'review', ticket_id: ticket.id }),
      );
    });

    it('should retry a first failure as the next attempt', async function () {
      const run: StationRecord = buildRun({ name: 'plan', status: 'running', attempt: 1 });
      const ticket: Ticket = buildTicket({ station: 'plan', stations: [run] });
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, run.id, { status: 'failed', reason: 'oom' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'plan', 2);
    });

    it('should fail the ticket on a second plan failure in a row', async function () {
      const first: StationRecord = buildRun({ name: 'plan', status: 'failed', attempt: 1 });
      const second: StationRecord = buildRun({ name: 'plan', status: 'running', attempt: 2 });
      const ticket: Ticket = buildTicket({ station: 'plan', stations: [first, second] });
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, second.id, { status: 'failed' });

      expect(model.updateState).toHaveBeenCalledWith(ticket.id, {
        status: 'failed',
        station: 'plan',
      });
      expect(model.createRun).not.toHaveBeenCalled();
    });

    it('should count failures only since the last success', async function () {
      const runs: StationRecord[] = [
        buildRun({ name: 'plan', status: 'failed', attempt: 1 }),
        buildRun({ name: 'plan', status: 'succeeded', attempt: 2 }),
        buildRun({ name: 'plan', status: 'running', attempt: 3 }),
      ];
      const ticket: Ticket = buildTicket({ station: 'plan', stations: runs });
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, runs[2].id, { status: 'failed' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'plan', 4);
    });

    it('should open a code_review gate when every PR is approved on R1', async function () {
      const run: StationRecord = buildRun({ name: 'review', status: 'running' });
      const ticket: Ticket = buildTicket({
        station: 'review',
        risk: { level: 'R1' },
        stations: [run],
      });
      const output = { result: { reviews: [{ verdict: 'approve' }, { verdict: 'approve' }] } };
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, run.id, { status: 'succeeded', output });

      expect(model.createGate).toHaveBeenCalledWith(ticket.id, 'code_review');
      expect(model.updateState).toHaveBeenCalledWith(ticket.id, {
        status: 'waiting',
        station: 'review',
      });
    });

    it('should reject a succeeded review without verdicts', async function () {
      const run: StationRecord = buildRun({ name: 'review', status: 'running' });
      const ticket: Ticket = buildTicket({ station: 'review', stations: [run] });
      reads(ticket);

      await expect(
        orchestrator.reportRun(context, ticket.id, run.id, { status: 'succeeded', output: {} }),
      ).rejects.toBeInstanceOf(BadRequestError);

      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should refuse and log a report the ticket state cannot take', async function () {
      const run: StationRecord = buildRun({ name: 'plan', status: 'running' });
      const ticket: Ticket = buildTicket({ status: 'waiting', station: 'plan', stations: [run] });
      reads(ticket);

      await expect(
        orchestrator.reportRun(context, ticket.id, run.id, { status: 'succeeded', output: {} }),
      ).rejects.toBeInstanceOf(ConflictError);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ ticket_id: ticket.id }),
        expect.any(String),
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
    });
  });

  describe('When sweeping runs that timed out', function () {
    beforeEach(function () {
      vi.useFakeTimers({ now: 10_000_000 });
    });

    afterEach(function () {
      orchestrator.close();
      vi.useRealTimers();
    });

    it('should fail each overdue run with reason timeout', async function () {
      const runs: StationRecord[] = [
        buildRun({ status: 'requested' }),
        buildRun({ status: 'requested' }),
      ];
      const tickets: Ticket[] = runs.map((run) => buildTicket({ stations: [run] }));
      model.listOverdueRuns.mockResolvedValue(
        runs.map(({ id }, i) => ({ id, ticket_id: tickets[i].id })),
      );
      reads(tickets[0]);
      reads(tickets[1]);

      await orchestrator.sweep();

      expect(model.listOverdueRuns).toHaveBeenCalledWith(
        Date.now() - REQUESTED_TIMEOUT,
        Date.now() - RUNNING_TIMEOUT,
      );
      expect(model.updateRun.mock.calls).toEqual(
        runs.map(({ id }) => [id, { status: 'failed', reason: 'timeout' }]),
      );
    });

    it('should go on to the next run when one fails', async function () {
      const runs: StationRecord[] = [
        buildRun({ status: 'requested' }),
        buildRun({ status: 'requested' }),
      ];
      const ticket: Ticket = buildTicket({ stations: [runs[1]] });
      model.listOverdueRuns.mockResolvedValue(runs.map(({ id }) => ({ id, ticket_id: ticket.id })));
      model.getById.mockRejectedValueOnce(new Error('lock timeout'));
      reads(ticket);

      await orchestrator.sweep();

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(runs[1].id, {
        status: 'failed',
        reason: 'timeout',
      });
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ run_id: runs[0].id }),
        expect.any(String),
      );
    });

    it('should sweep every interval until closed', async function () {
      model.listOverdueRuns.mockResolvedValue([]);

      orchestrator.startSweep();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL * 2);

      expect(model.listOverdueRuns).toHaveBeenCalledTimes(2);

      orchestrator.close();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL * 2);

      expect(model.listOverdueRuns).toHaveBeenCalledTimes(2);
    });

    it('should log a sweep that fails and keep sweeping', async function () {
      const err: Error = new Error('connection lost');
      model.listOverdueRuns.mockRejectedValueOnce(err).mockResolvedValue([]);

      orchestrator.startSweep();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL * 2);

      expect(logger.error).toHaveBeenCalledWith({ err }, expect.any(String));
      expect(model.listOverdueRuns).toHaveBeenCalledTimes(2);
    });
  });
});
