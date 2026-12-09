import { CreateTicketInput, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { Recorded, TicketsOrchestrator } from '../../src/servers/tickets/tickets.orchestrator';
import { StationRow } from '../../src/integrations/postgres/postgres.types';
import { ConflictError, NotFoundError } from '../../src/helpers/errors';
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
    getRun: vi.fn(),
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

      const reported: Recorded = await orchestrator.reportRun(context, ticket.id, run.id, {
        status: 'running',
      });

      expect(reported).toEqual({ run: { id: run.id, status: 'running' }, changed: true });
      expect(model.getById).toHaveBeenCalledWith(ticket.id, 'wait');
      expect(model.updateRun).toHaveBeenCalledWith(run.id, { status: 'running' });
      expect(model.updateState).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it.each(['running', 'succeeded', 'failed'] as const)(
      'should quietly change nothing for a repeated %s report',
      async function (stored) {
        const run: StationRecord = buildRun({ status: stored });
        const ticket: Ticket = buildTicket({ stations: [run] });
        reads(ticket);

        const reported: Recorded = await orchestrator.reportRun(context, ticket.id, run.id, {
          status: stored,
        });

        expect(reported).toEqual({ run, changed: false });
        expect(model.updateRun).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.each([
      ['a run that already succeeded', 'succeeded', 'in_progress', 'failed'],
      ['a run that already failed', 'failed', 'in_progress', 'running'],
      ['a cancelled ticket', 'requested', 'cancelled', 'running'],
    ] as const)(
      'should change nothing and warn for %s',
      async function (_label, stored, ticketStatus, reportedStatus) {
        const run: StationRecord = buildRun({ status: stored });
        const ticket: Ticket = buildTicket({ status: ticketStatus, stations: [run] });
        reads(ticket);

        const reported: Recorded = await orchestrator.reportRun(context, ticket.id, run.id, {
          status: reportedStatus,
        });

        expect(reported).toEqual({ run, changed: false });
        expect(model.updateRun).not.toHaveBeenCalled();
        expect(model.updateState).not.toHaveBeenCalled();
        expect(publishStationRequested).not.toHaveBeenCalled();
        expect(logger.warn).toHaveBeenCalledWith(
          {
            context,
            ticket_id: ticket.id,
            ticket_key: ticket.key,
            run_id: run.id,
            stored,
            reported: reportedStatus,
          },
          expect.any(String),
        );
      },
    );

    it('should answer not found for a run the ticket does not have', async function () {
      const ticket: Ticket = buildTicket({ stations: [buildRun()] });
      reads(ticket);

      await expect(
        orchestrator.reportRun(context, ticket.id, 'other-run', { status: 'running' }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('should store the output, request the next station and log the move', async function () {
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
      expect(logger.info).toHaveBeenCalledWith(
        {
          context,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          reason: undefined,
          from: { status: 'in_progress', station: 'build' },
          to: { status: 'in_progress', station: 'review' },
          actions: [{ type: 'request_run', station: 'review' }],
        },
        'Ticket moved',
      );
    });

    it('should retry a first failure as the next attempt', async function () {
      const run: StationRecord = buildRun({ name: 'plan', status: 'running', attempt: 1 });
      const ticket: Ticket = buildTicket({ station: 'plan', stations: [run] });
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, run.id, { status: 'failed', reason: 'oom' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'plan', 2);
    });

    it('should fail the ticket on a second plan failure in a row, and warn', async function () {
      const first: StationRecord = buildRun({ name: 'plan', status: 'failed', attempt: 1 });
      const second: StationRecord = buildRun({ name: 'plan', status: 'running', attempt: 2 });
      const ticket: Ticket = buildTicket({ station: 'plan', stations: [first, second] });
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, second.id, {
        status: 'failed',
        reason: 'model error',
      });

      expect(model.updateState).toHaveBeenCalledWith(ticket.id, {
        status: 'failed',
        station: 'plan',
      });
      expect(model.createRun).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          ticket_id: ticket.id,
          reason: 'model error',
          to: { status: 'failed', station: 'plan' },
        }),
        'Ticket needs a person',
      );
    });

    it('should store the reason cut to 2,000 characters and log it cut to 200', async function () {
      const run: StationRecord = buildRun({ name: 'plan', status: 'running', attempt: 1 });
      const ticket: Ticket = buildTicket({ station: 'plan', stations: [run] });
      const reason: string = 'x'.repeat(2_500);
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, run.id, { status: 'failed', reason });

      expect(model.updateRun).toHaveBeenCalledWith(run.id, {
        status: 'failed',
        reason: reason.slice(0, 2_000),
      });
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ reason: reason.slice(0, 200) }),
        'Ticket moved',
      );
    });

    it('should fail with not found when the ticket is gone after the move', async function () {
      const run: StationRecord = buildRun({ name: 'plan', status: 'running' });
      const ticket: Ticket = buildTicket({ station: 'plan', stations: [run] });
      model.getById.mockResolvedValueOnce(ticket).mockResolvedValueOnce(undefined);

      await expect(
        orchestrator.reportRun(context, ticket.id, run.id, { status: 'failed' }),
      ).rejects.toBeInstanceOf(NotFoundError);

      expect(publishStationRequested).not.toHaveBeenCalled();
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

    it('should open plan_approval and publish nothing when plan succeeds on R2', async function () {
      const run: StationRecord = buildRun({ name: 'plan', status: 'running' });
      const ticket: Ticket = buildTicket({
        station: 'plan',
        risk: { level: 'R2' },
        stations: [run],
      });
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, run.id, { status: 'succeeded', output: {} });

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
      expect(model.updateState).toHaveBeenCalledWith(ticket.id, {
        status: 'waiting',
        station: 'plan',
      });
      expect(model.createRun).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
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

    it('should open no gate, stay in progress and publish nothing when R0 is approved', async function () {
      const run: StationRecord = buildRun({ name: 'review', status: 'running' });
      const ticket: Ticket = buildTicket({
        station: 'review',
        risk: { level: 'R0' },
        stations: [run],
      });
      const output = { result: { reviews: [{ verdict: 'approve' }] } };
      reads(ticket);

      await orchestrator.reportRun(context, ticket.id, run.id, { status: 'succeeded', output });

      expect(model.createGate).not.toHaveBeenCalled();
      expect(model.createRun).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledWith(ticket.id, {
        status: 'in_progress',
        station: 'review',
      });
      expect(publishStationRequested).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ ticket_id: ticket.id, ticket_key: ticket.key }),
        'R0 ticket waits for merge (GM-025)',
      );
    });

    it.each([
      ['no result', {}],
      ['no reviews', { result: {} }],
      ['an empty reviews list', { result: { reviews: [] } }],
      [
        'an unknown verdict',
        { result: { reviews: [{ verdict: 'approve' }, { verdict: 'lgtm' }] } },
      ],
    ])(
      'should record a succeeded review with %s as failed and retry it',
      async function (_label, output) {
        const run: StationRecord = buildRun({ name: 'review', status: 'running' });
        const ticket: Ticket = buildTicket({ station: 'review', stations: [run] });
        reads(ticket);

        const reported: Recorded = await orchestrator.reportRun(context, ticket.id, run.id, {
          status: 'succeeded',
          output,
        });

        expect(reported.changed).toBe(true);
        expect(model.updateRun).toHaveBeenCalledWith(run.id, {
          status: 'failed',
          output,
          reason: 'invalid review output',
        });
        expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'review', 2);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ ticket_id: ticket.id, run_id: run.id }),
          expect.any(String),
        );
      },
    );

    it('should refuse and log a report the ticket state cannot take', async function () {
      const run: StationRecord = buildRun({ name: 'plan', status: 'running' });
      const ticket: Ticket = buildTicket({ status: 'waiting', station: 'plan', stations: [run] });
      reads(ticket);

      await expect(
        orchestrator.reportRun(context, ticket.id, run.id, { status: 'succeeded', output: {} }),
      ).rejects.toBeInstanceOf(ConflictError);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ context, ticket_id: ticket.id, ticket_key: ticket.key }),
        'Refused an input that does not fit',
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
    });
  });

  describe('When sweeping runs that timed out', function () {
    const NOW: number = 10_000_000;

    // A run the sweep lists, and its row when read again under the lock.
    function overdue(status: 'requested' | 'running', row: Partial<StationRow> = {}): Ticket {
      const run: StationRecord = buildRun({ status });
      const ticket: Ticket = buildTicket({ stations: [run] });
      const late: number = NOW - 2 * RUNNING_TIMEOUT;

      model.listOverdueRuns.mockResolvedValue([{ id: run.id, ticket_id: ticket.id }]);
      model.getRun.mockResolvedValue({ id: run.id, status, created: late, modified: late, ...row });
      reads(ticket);

      return ticket;
    }

    beforeEach(function () {
      vi.useFakeTimers({ now: NOW });
    });

    afterEach(async function () {
      await orchestrator.close();
      vi.useRealTimers();
    });

    it.each(['requested', 'running'] as const)(
      'should fail an overdue %s run with reason timeout',
      async function (status) {
        const ticket: Ticket = overdue(status);
        const [run] = ticket.stations;

        await orchestrator.sweep();

        expect(model.listOverdueRuns).toHaveBeenCalledWith(
          NOW - REQUESTED_TIMEOUT,
          NOW - RUNNING_TIMEOUT,
        );
        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(run.id, {
          status: 'failed',
          reason: 'timeout',
        });
        expect(model.getById).toHaveBeenCalledWith(ticket.id, 'skip_locked');
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ run_id: run.id }),
          'Failed a run that timed out',
        );
      },
    );

    it('should skip a ticket another transaction holds, and log nothing', async function () {
      overdue('running');
      model.getById.mockReset().mockResolvedValue(undefined);

      await orchestrator.sweep();

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should wait rather than fail the ticket when a second plan run times out', async function () {
      const first: StationRecord = buildRun({ name: 'plan', status: 'failed', attempt: 1 });
      const second: StationRecord = buildRun({ name: 'plan', status: 'running', attempt: 2 });
      const ticket: Ticket = buildTicket({ station: 'plan', stations: [first, second] });
      const late: number = NOW - 2 * RUNNING_TIMEOUT;
      model.listOverdueRuns.mockResolvedValue([{ id: second.id, ticket_id: ticket.id }]);
      model.getRun.mockResolvedValue({ status: 'running', created: late, modified: late });
      reads(ticket);

      await orchestrator.sweep();

      expect(model.updateState).toHaveBeenCalledWith(ticket.id, {
        status: 'waiting',
        station: 'plan',
      });
      expect(model.createRun).not.toHaveBeenCalled();
    });

    it.each([
      [
        'that started since it was listed',
        'requested',
        { status: 'running', modified: 10_000_000 - 1_000 },
      ],
      ['that ended since it was listed', 'requested', { status: 'failed' }],
      ['that ended while running', 'running', { status: 'succeeded' }],
      ['still running within its timeout', 'running', { modified: 10_000_000 - 1_000 }],
      ['created within its timeout', 'requested', { created: 10_000_000 - 1_000 }],
    ] as const)('should skip a run %s', async function (_label, status, row) {
      overdue(status, row);

      await orchestrator.sweep();

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('should go on to the next run when one fails', async function () {
      const runs: StationRecord[] = [
        buildRun({ status: 'requested' }),
        buildRun({ status: 'requested' }),
      ];
      const ticket: Ticket = buildTicket({ stations: [runs[1]] });
      const late: number = NOW - 2 * REQUESTED_TIMEOUT;
      model.listOverdueRuns.mockResolvedValue(runs.map(({ id }) => ({ id, ticket_id: ticket.id })));
      model.getRun.mockResolvedValue({ status: 'requested', created: late, modified: late });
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

      await orchestrator.close();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL * 2);

      expect(model.listOverdueRuns).toHaveBeenCalledTimes(2);
    });

    it('should skip a tick while a sweep is still running, and close after it', async function () {
      let finish: (runs: []) => void = () => {};
      model.listOverdueRuns.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      orchestrator.startSweep();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL * 3);

      expect(model.listOverdueRuns).toHaveBeenCalledTimes(1);

      let closed: boolean = false;
      const closing: Promise<void> = orchestrator.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(closed).toBe(false);

      finish([]);
      await closing;

      expect(closed).toBe(true);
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
