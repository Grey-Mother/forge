import { CreateTicketInput, PipelineTicket } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { RunReport, StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { TicketsOrchestrator } from '../../src/servers/tickets/tickets.orchestrator';
import { buildPipelineTicket, buildRun, buildTicket } from '../utils/builders';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { Recorded, Run } from '../../src/servers/tickets/tickets.types';
import { ConflictError, NotFoundError } from '../../src/helpers/errors';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { TicketState } from '../../src/servers/tickets/tickets.types';
import { buildArtifact, buildArtifactInput } from '../utils/builders';
import { Artifacts, Headers } from '../../src/helpers/constants';
import { RequestContext } from '../../src/middlewares/context';
import { logger } from '../../src/helpers/logger';
import { randomUUID } from 'crypto';
import { Context } from 'koa';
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
  const context: RequestContext = { [Headers.X_REQUEST_ID]: randomUUID() };
  const userId: string = randomUUID();

  // NOTE: a model whose transaction runs the work with itself; each test sets what it reads
  const model = {
    transaction: vi.fn(),
    create: vi.fn(),
    getByIdForUpdate: vi.fn(),
    updateState: vi.fn(),
    createRun: vi.fn(),
    updateRun: vi.fn(),
    createGate: vi.fn(),
    listOverdueRuns: vi.fn(),
    artifacts: vi.fn(),
    hasArtifact: vi.fn(),
    attachArtifact: vi.fn(),
    countArtifacts: vi.fn(),
  };
  const publishStationRequested = vi.fn();
  let orchestrator: TicketsOrchestrator;

  // NOTE: the request of a run's pod, or of the person who creates a ticket
  function requestFor(ticketId: string = randomUUID(), runId: string = randomUUID()): Context {
    const ctx = { context, params: { id: ticketId, run_id: runId }, get: () => userId };

    return ctx as unknown as Context;
  }

  function report(ticket: PipelineTicket, run: Run, reported: RunReport): Promise<Recorded> {
    return orchestrator.reportRun(requestFor(ticket.id, run.id), reported);
  }

  // NOTE: the ticket the model reads under the lock, and its run as the update answers it
  function reads(ticket: PipelineTicket): void {
    model.getByIdForUpdate.mockResolvedValue(ticket);
    model.updateRun.mockImplementation(async (id: string, { status }: RunReport) => ({
      ...ticket.stations.find((run) => run.id === id),
      status,
    }));
  }

  function toRecord({ id, name, status, attempt }: Run): StationRecord {
    return { id, name, status, attempt };
  }

  beforeEach(function () {
    vi.resetAllMocks();

    orchestrator = new TicketsOrchestrator(
      model as unknown as TicketsModel,
      { publishStationRequested } as unknown as TicketsService,
    );

    model.transaction.mockImplementation((work) => work(model));
    model.createRun.mockImplementation(async (_ticketId, name, attempt) =>
      buildRun({ name, attempt }),
    );
    model.updateRun.mockImplementation(async (id, { status }) => buildRun({ id, status }));
    model.updateState.mockImplementation(
      async (id: string, { status, station }: TicketState, runs: Run[]) =>
        buildTicket({ id, status, station, stations: runs.map(toRecord) }),
    );
  });

  afterEach(async function () {
    await orchestrator.close();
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
      const saved: PipelineTicket = buildPipelineTicket({ status: 'ready', station: 'intake' });
      const run: Run = buildRun({ name: 'plan', attempt: 1 });
      const started: Ticket = buildTicket({ id: saved.id, stations: [toRecord(run)] });

      model.create.mockResolvedValue(saved);
      model.createRun.mockResolvedValue(run);
      model.updateState.mockResolvedValue(started);

      const ticket: Ticket = await orchestrator.create(requestFor(), input);

      expect(ticket).toEqual(started);
      expect(model.create).toHaveBeenCalledWith(input, userId);
      expect(model.createRun).toHaveBeenCalledWith(saved.id, 'plan', 1);
      expect(model.updateState).toHaveBeenCalledWith(
        saved.id,
        { status: 'in_progress', station: 'plan' },
        [run],
      );
      expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(context, {
        run_id: run.id,
        ticket_id: started.id,
        ticket_key: started.key,
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: started.repositories,
      });
    });

    it('should return the ticket when the publish fails', async function () {
      const saved: PipelineTicket = buildPipelineTicket({ status: 'ready', station: 'intake' });
      const started: Ticket = buildTicket({ id: saved.id });

      model.create.mockResolvedValue(saved);
      model.updateState.mockResolvedValue(started);
      publishStationRequested.mockRejectedValue(new Error('broker unavailable'));

      await expect(orchestrator.create(requestFor(), input)).resolves.toEqual(started);
    });

    it('should save and publish nothing when the transaction fails', async function () {
      const err: Error = new Error('connection lost');

      model.create.mockResolvedValue(buildPipelineTicket({ status: 'ready', station: 'intake' }));
      model.createRun.mockRejectedValue(err);

      await expect(orchestrator.create(requestFor(), input)).rejects.toBe(err);

      expect(model.updateState).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it('should keep a ticket whose publish failed, and retry its run once the sweep fails it', async function () {
      const saved: PipelineTicket = buildPipelineTicket({ status: 'ready', station: 'intake' });
      const run: Run = buildRun({ name: 'plan', attempt: 1 });
      const overdue: Run = { ...run, created: Date.now() - 2 * REQUESTED_TIMEOUT };

      model.create.mockResolvedValue(saved);
      model.createRun.mockResolvedValueOnce(run);
      publishStationRequested.mockRejectedValueOnce(new Error('broker unavailable'));

      const ticket: Ticket = await orchestrator.create(requestFor(), input);

      model.listOverdueRuns.mockResolvedValue([{ id: run.id, ticket_id: ticket.id }]);
      model.getByIdForUpdate.mockResolvedValue(
        buildPipelineTicket({ id: ticket.id, key: ticket.key, stations: [overdue] }),
      );

      await orchestrator.sweep();

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(run.id, {
        status: 'failed',
        reason: 'timeout',
      });
      expect(publishStationRequested).toHaveBeenCalledTimes(2);
      expect(publishStationRequested).toHaveBeenLastCalledWith(
        expect.objectContaining({
          [Headers.X_REQUEST_ID]: expect.any(String),
          ticket_id: ticket.id,
        }),
        expect.objectContaining({ ticket_id: ticket.id, station: 'plan', attempt: 2 }),
      );
    });
  });

  describe('When a run reports', function () {
    it('should move a requested run to running and nothing else', async function () {
      const run: Run = buildRun({ status: 'requested' });
      const ticket: PipelineTicket = buildPipelineTicket({ stations: [run] });

      reads(ticket);

      const reported: Recorded = await report(ticket, run, { status: 'running' });

      expect(reported).toEqual({
        run: { ...toRecord(run), status: 'running' },
        changed: true,
        artifacts: [],
      });
      expect(model.getByIdForUpdate).toHaveBeenCalledWith(ticket.id, false);
      expect(model.updateRun).toHaveBeenCalledWith(run.id, { status: 'running' });
      expect(model.updateState).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'running', stored: 'running' },
      { name: 'succeeded', stored: 'succeeded' },
      { name: 'failed', stored: 'failed' },
    ] as const)(
      'should quietly change nothing for a repeated $name report',
      async function ({ stored }) {
        const run: Run = buildRun({ status: stored });
        const ticket: PipelineTicket = buildPipelineTicket({ stations: [run] });

        reads(ticket);

        const reported: Recorded = await report(ticket, run, { status: stored });

        expect(reported).toEqual({ run: toRecord(run), changed: false, artifacts: [] });
        expect(model.updateRun).not.toHaveBeenCalled();
        expect(logger.warn).not.toHaveBeenCalled();
      },
    );

    it.each([
      {
        name: 'a run that already succeeded',
        stored: 'succeeded',
        ticketStatus: 'in_progress',
        reportedStatus: 'failed',
      },
      {
        name: 'a run that already failed',
        stored: 'failed',
        ticketStatus: 'in_progress',
        reportedStatus: 'running',
      },
      {
        name: 'a cancelled ticket',
        stored: 'requested',
        ticketStatus: 'cancelled',
        reportedStatus: 'running',
      },
    ] as const)(
      'should change nothing and warn for $name',
      async function ({ stored, ticketStatus, reportedStatus }) {
        const run: Run = buildRun({ status: stored });
        const ticket: PipelineTicket = buildPipelineTicket({
          status: ticketStatus,
          stations: [run],
        });

        reads(ticket);

        const reported: Recorded = await report(ticket, run, { status: reportedStatus });

        expect(reported).toEqual({ run: toRecord(run), changed: false, artifacts: [] });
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

    describe('with artifacts', function () {
      const create = vi.fn();
      let item: CreateArtifactInput;
      let artifact: Artifact;
      let run: Run;

      beforeEach(function () {
        item = buildArtifactInput();
        artifact = buildArtifact(item);
        run = buildRun({ name: 'plan', status: 'running' });

        create.mockReset();
        create.mockResolvedValue(artifact);
        model.artifacts.mockReturnValue({ create });
        model.hasArtifact.mockResolvedValue(false);
        model.countArtifacts.mockResolvedValue(1);
      });

      it('should save and attach them before it updates the run, and return them', async function () {
        const ticket: PipelineTicket = buildPipelineTicket({ stations: [run] });
        const ended: RunReport = { status: 'succeeded', artifacts: [item] };

        reads(ticket);

        const reported: Recorded = await report(ticket, run, ended);
        const [attachOrder]: number[] = model.attachArtifact.mock.invocationCallOrder;
        const [updateOrder]: number[] = model.updateRun.mock.invocationCallOrder;

        expect(reported.artifacts).toEqual([artifact]);
        expect(model.attachArtifact).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          artifact.id,
          Artifacts.AGENT_USER_ID,
        );
        expect(attachOrder).toBeLessThan(updateOrder);
        expect(publishStationRequested).not.toHaveBeenCalled();
      });

      it.each([
        { name: 'a cancelled ticket', stored: 'requested', ticketStatus: 'cancelled' },
        { name: 'a run that already ended', stored: 'failed', ticketStatus: 'in_progress' },
        { name: 'a repeated report', stored: 'succeeded', ticketStatus: 'in_progress' },
      ] as const)('should save nothing for $name', async function ({ stored, ticketStatus }) {
        const ignored: Run = buildRun({ status: stored });
        const ticket: PipelineTicket = buildPipelineTicket({
          status: ticketStatus,
          stations: [ignored],
        });

        const ended: RunReport = { status: 'succeeded', artifacts: [item] };

        reads(ticket);

        const reported: Recorded = await report(ticket, ignored, ended);

        expect(reported).toEqual({ run: toRecord(ignored), changed: false, artifacts: [] });
        expect(model.artifacts).not.toHaveBeenCalled();
        expect(model.attachArtifact).not.toHaveBeenCalled();
      });

      it('should refuse a report that leaves the ticket over its limit, and keep the run open', async function () {
        const ticket: PipelineTicket = buildPipelineTicket({ stations: [run] });
        const ended: RunReport = { status: 'succeeded', artifacts: [item] };
        const count: number = Artifacts.MAX_PER_TICKET + 1;
        const expected: ConflictError = new ConflictError(
          `Ticket '${ticket.id}' would have ${count} artifacts; the limit is ${Artifacts.MAX_PER_TICKET}`,
        );

        reads(ticket);
        model.countArtifacts.mockResolvedValue(count);

        const reported: Promise<Recorded> = report(ticket, run, ended);

        await expect(reported).rejects.toEqual(expected);
        expect(model.updateRun).not.toHaveBeenCalled();
        expect(model.updateState).not.toHaveBeenCalled();
        expect(publishStationRequested).not.toHaveBeenCalled();
      });
    });

    it('should answer not found for a ticket that does not exist', async function () {
      const ticketId: string = randomUUID();

      model.getByIdForUpdate.mockResolvedValue(undefined);

      await expect(
        orchestrator.reportRun(requestFor(ticketId), { status: 'running' }),
      ).rejects.toEqual(new NotFoundError(`Ticket '${ticketId}' does not exist`));
    });

    it('should answer not found for a run the ticket does not have', async function () {
      const ticket: PipelineTicket = buildPipelineTicket({ stations: [buildRun()] });
      const runId: string = randomUUID();

      reads(ticket);

      await expect(
        orchestrator.reportRun(requestFor(ticket.id, runId), { status: 'running' }),
      ).rejects.toEqual(new NotFoundError(`Run '${runId}' does not exist`));
    });

    it('should store the output, request the next station and log the move', async function () {
      const run: Run = buildRun({ name: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'build',
        risk: { level: 'R1' },
        stations: [run],
      });
      const output: Record<string, unknown> = {
        status: 'succeeded',
        result: { pull_requests: [] },
      };

      reads(ticket);

      await report(ticket, run, { status: 'succeeded', output });

      expect(model.updateRun).toHaveBeenCalledWith(run.id, { status: 'succeeded', output });
      expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'review', 1);
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'in_progress', station: 'review', risk: 'R1' },
        [
          expect.objectContaining({ id: run.id, status: 'succeeded' }),
          expect.objectContaining({ name: 'review' }),
        ],
      );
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
      const run: Run = buildRun({ name: 'plan', status: 'running', attempt: 1 });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', stations: [run] });

      reads(ticket);

      await report(ticket, run, { status: 'failed', reason: 'oom' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'plan', 2);
    });

    it('should fail the ticket on a second plan failure in a row, and warn', async function () {
      const first: Run = buildRun({ name: 'plan', status: 'failed', attempt: 1 });
      const second: Run = buildRun({ name: 'plan', status: 'running', attempt: 2 });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        stations: [first, second],
      });

      reads(ticket);

      await report(ticket, second, { status: 'failed', reason: 'model error' });

      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'failed', station: 'plan' },
        expect.any(Array),
      );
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

    it('should log the reason cut to 200 characters', async function () {
      const run: Run = buildRun({ name: 'plan', status: 'running', attempt: 1 });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', stations: [run] });
      const reason: string = 'x'.repeat(2_000);

      reads(ticket);

      await report(ticket, run, { status: 'failed', reason });

      expect(model.updateRun).toHaveBeenCalledWith(run.id, { status: 'failed', reason });
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ reason: reason.slice(0, 200) }),
        'Ticket moved',
      );
    });

    it('should count failures only since the last success', async function () {
      const runs: Run[] = [
        buildRun({ name: 'plan', status: 'failed', attempt: 1 }),
        buildRun({ name: 'plan', status: 'succeeded', attempt: 2 }),
        buildRun({ name: 'plan', status: 'running', attempt: 3 }),
      ];
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', stations: runs });

      reads(ticket);

      await report(ticket, runs[2], { status: 'failed' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, 'plan', 4);
    });

    it('should open plan_approval and publish nothing when plan succeeds on R2', async function () {
      const run: Run = buildRun({ name: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R2' },
        stations: [run],
      });

      reads(ticket);

      await report(ticket, run, { status: 'succeeded', output: {} });

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'plan', risk: 'R2' },
        expect.any(Array),
      );
      expect(model.createRun).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it('should open a code_review gate when every PR is approved on R1', async function () {
      const run: Run = buildRun({ name: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R1' },
        stations: [run],
      });
      const output: Record<string, unknown> = {
        result: { reviews: [{ verdict: 'approve' }, { verdict: 'approve' }] },
      };

      reads(ticket);

      await report(ticket, run, { status: 'succeeded', output });

      expect(model.createGate).toHaveBeenCalledWith(ticket.id, 'code_review');
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'review', risk: 'R1' },
        expect.any(Array),
      );
    });

    it('should open no gate, stay in progress and publish nothing when R0 is approved', async function () {
      const run: Run = buildRun({ name: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R0' },
        stations: [run],
      });
      const output: Record<string, unknown> = { result: { reviews: [{ verdict: 'approve' }] } };

      reads(ticket);

      await report(ticket, run, { status: 'succeeded', output });

      expect(model.createGate).not.toHaveBeenCalled();
      expect(model.createRun).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'in_progress', station: 'review', risk: 'R0' },
        expect.any(Array),
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ ticket_id: ticket.id, ticket_key: ticket.key }),
        'Ticket waits for merge (GM-025)',
      );
    });

    it.each([
      { name: 'no result', output: {} },
      { name: 'no reviews', output: { result: {} } },
      { name: 'an empty reviews list', output: { result: { reviews: [] } } },
      {
        name: 'an unknown verdict',
        output: { result: { reviews: [{ verdict: 'approve' }, { verdict: 'lgtm' }] } },
      },
    ])(
      'should record a succeeded review with $name as failed and retry it',
      async function ({ output }) {
        const run: Run = buildRun({ name: 'review', status: 'running' });
        const ticket: PipelineTicket = buildPipelineTicket({ station: 'review', stations: [run] });

        reads(ticket);

        const reported: Recorded = await report(ticket, run, { status: 'succeeded', output });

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
      const run: Run = buildRun({ name: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        status: 'waiting',
        station: 'plan',
        stations: [run],
      });

      reads(ticket);

      await expect(report(ticket, run, { status: 'succeeded', output: {} })).rejects.toBeInstanceOf(
        ConflictError,
      );

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ context, ticket_id: ticket.id, ticket_key: ticket.key }),
        'Refused an input that does not fit',
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
    });
  });

  describe('When sweeping runs that timed out', function () {
    const NOW: number = 10_000_000;
    const LATE: number = NOW - 2 * RUNNING_TIMEOUT;

    // NOTE: a run the sweep lists, as it reads it again under the ticket's lock
    function overdue(run: Run, station: Run['name'] = 'plan'): PipelineTicket {
      const ticket: PipelineTicket = buildPipelineTicket({ station, stations: [run] });

      model.listOverdueRuns.mockResolvedValue([{ id: run.id, ticket_id: ticket.id }]);
      reads(ticket);

      return ticket;
    }

    beforeEach(function () {
      vi.useFakeTimers({ now: NOW });
    });

    afterEach(function () {
      vi.useRealTimers();
    });

    it.each([
      { name: 'requested', status: 'requested' },
      { name: 'running', status: 'running' },
    ] as const)(
      'should fail an overdue $name run with reason timeout',
      async function ({ status }) {
        const run: Run = buildRun({ status, created: LATE, modified: LATE });
        const ticket: PipelineTicket = overdue(run);

        await orchestrator.sweep();

        expect(model.listOverdueRuns).toHaveBeenCalledWith(
          NOW - REQUESTED_TIMEOUT,
          NOW - RUNNING_TIMEOUT,
        );
        expect(model.getByIdForUpdate).toHaveBeenCalledWith(ticket.id, true);
        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(run.id, {
          status: 'failed',
          reason: 'timeout',
        });
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ run_id: run.id }),
          'Failed a run that timed out',
        );
      },
    );

    it('should skip a ticket another transaction holds, and log nothing', async function () {
      overdue(buildRun({ status: 'running', created: LATE, modified: LATE }));
      model.getByIdForUpdate.mockResolvedValue(undefined);

      await orchestrator.sweep();

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should wait rather than fail the ticket when a second plan run times out', async function () {
      const first: Run = buildRun({ name: 'plan', status: 'failed', attempt: 1 });
      const second: Run = buildRun({
        name: 'plan',
        status: 'running',
        attempt: 2,
        created: LATE,
        modified: LATE,
      });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        stations: [first, second],
      });

      model.listOverdueRuns.mockResolvedValue([{ id: second.id, ticket_id: ticket.id }]);
      reads(ticket);

      await orchestrator.sweep();

      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'plan' },
        expect.any(Array),
      );
      expect(model.createRun).not.toHaveBeenCalled();
    });

    it.each([
      {
        name: 'that started since it was listed',
        run: { status: 'running', created: LATE, modified: NOW - 1_000 },
      },
      { name: 'that ended since it was listed', run: { status: 'failed', created: LATE } },
      {
        name: 'that ended while running',
        run: { status: 'succeeded', created: LATE, modified: LATE },
      },
      {
        name: 'still running within its timeout',
        run: { status: 'running', created: LATE, modified: NOW - 1_000 },
      },
      { name: 'created within its timeout', run: { status: 'requested', created: NOW - 1_000 } },
    ] as const)('should skip a run $name', async function ({ run }) {
      overdue(buildRun(run));

      await orchestrator.sweep();

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('should go on to the next run when one fails', async function () {
      const runs: Run[] = [
        buildRun({ status: 'requested', created: LATE }),
        buildRun({ status: 'requested', created: LATE }),
      ];
      const ticket: PipelineTicket = buildPipelineTicket({ stations: [runs[1]] });

      model.listOverdueRuns.mockResolvedValue(runs.map(({ id }) => ({ id, ticket_id: ticket.id })));
      model.getByIdForUpdate
        .mockRejectedValueOnce(new Error('lock timeout'))
        .mockResolvedValueOnce(ticket);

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

    it('should stop between runs once it is closing', async function () {
      const runs: Run[] = [
        buildRun({ status: 'requested', created: LATE }),
        buildRun({ status: 'requested', created: LATE }),
      ];
      const ticket: PipelineTicket = buildPipelineTicket({ stations: runs });
      let release: (held: undefined) => void = () => {};

      model.listOverdueRuns.mockResolvedValue(runs.map(({ id }) => ({ id, ticket_id: ticket.id })));
      model.getByIdForUpdate.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));

      const sweeping: Promise<void> = orchestrator.sweep();

      await vi.advanceTimersByTimeAsync(0);

      const closing: Promise<void> = orchestrator.close();

      release(undefined);
      await sweeping;
      await closing;

      expect(model.getByIdForUpdate).toHaveBeenCalledTimes(1);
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
      let closed: boolean = false;

      model.listOverdueRuns.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      orchestrator.startSweep();
      await vi.advanceTimersByTimeAsync(SWEEP_INTERVAL * 3);

      expect(model.listOverdueRuns).toHaveBeenCalledTimes(1);

      const closing: Promise<void> = (async (): Promise<void> => {
        await orchestrator.close();

        closed = true;
      })();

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
