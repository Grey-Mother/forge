import { TicketFilters, TicketList, TicketSummary } from '../../src/servers/tickets/tickets.types';
import { PlanRunInput, RunInput, StationRecord } from '../../src/servers/tickets/tickets.types';
import { StationRequested, Ticket } from '../../src/servers/tickets/tickets.types';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { RequestContext } from '../../src/middlewares/context';
import { Pagination } from '../../src/middlewares/paginate';
import { buildRun, buildTicket } from '../utils/builders';
import { NotFoundError } from '../../src/helpers/errors';
import { Headers } from '../../src/helpers/constants';
import { logger } from '../../src/helpers/logger';
import { env } from '../../src/helpers/env';
import { randomUUID } from 'crypto';
import { ZodError } from 'zod';
import { Context } from 'koa';
import { vi } from 'vitest';

// env.ts hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/env', () => ({
  env: { KAFKA_ACKS: -1, KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested' },
}));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When publishing station.requested', function () {
  const input: StationRequested = {
    run_id: randomUUID(),
    ticket_id: randomUUID(),
    ticket_key: 'FAC-123',
    station: 'build',
    agent_type: 'code',
    attempt: 2,
    repositories: ['ludeo/forge'],
  };
  const send = vi.fn();
  const producer = { send } as unknown as KafkaProducer;
  const ticketsService: TicketsService = new TicketsService({} as TicketsModel, producer);
  let requestId: string;
  let context: RequestContext;

  beforeEach(function () {
    vi.resetAllMocks();

    requestId = randomUUID();
    context = { [Headers.X_REQUEST_ID]: requestId };
  });

  it('should send the event keyed by ticket_key with the request id and the configured acks', async function () {
    const event: StationRequested = await ticketsService.publishStationRequested(context, input);

    expect(event).toEqual(input);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      topic: env.KAFKA_STATION_REQUESTED_TOPIC,
      acks: env.KAFKA_ACKS,
      messages: [
        {
          key: input.ticket_key,
          value: JSON.stringify(input),
          headers: { [Headers.X_REQUEST_ID]: requestId },
        },
      ],
    });
    expect(logger.info).toHaveBeenCalledWith(
      {
        context,
        run_id: input.run_id,
        ticket_id: input.ticket_id,
        ticket_key: input.ticket_key,
        station: input.station,
        attempt: input.attempt,
      },
      expect.any(String),
    );
  });

  it('should share one producer between concurrent calls', async function () {
    const calls: number = 5;
    const runIds: string[] = Array.from({ length: calls }, () => randomUUID());

    const events: StationRequested[] = await Promise.all(
      runIds.map((run_id) => ticketsService.publishStationRequested(context, { ...input, run_id })),
    );

    expect(send).toHaveBeenCalledTimes(calls);
    expect(events.map((event) => event.run_id)).toEqual(runIds);
  });

  it('should send without the header when the request has no id', async function () {
    await ticketsService.publishStationRequested({}, input);

    expect(send.mock.calls[0][0].messages[0].headers).toEqual({});
  });

  it.each([
    { name: 'attempt 0', invalid: { ...input, attempt: 0 } },
    { name: 'a missing run_id', invalid: { ...input, run_id: undefined } },
    { name: 'an unknown agent_type', invalid: { ...input, agent_type: 'deploy' } },
  ])('should log and throw before sending an event with $name', async function ({ invalid }) {
    await expect(
      ticketsService.publishStationRequested(context, invalid as StationRequested),
    ).rejects.toBeInstanceOf(ZodError);

    expect(send).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(ZodError), ticket_key: input.ticket_key }),
      'Failed to publish station.requested',
    );
  });

  it('should let a send error reach the caller', async function () {
    const err: Error = new Error('broker unavailable');
    send.mockRejectedValue(err);

    await expect(ticketsService.publishStationRequested(context, input)).rejects.toBe(err);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err, run_id: input.run_id, ticket_key: input.ticket_key }),
      expect.any(String),
    );
    expect(logger.info).not.toHaveBeenCalled();
  });
});

describe('When getting the input of a run', function () {
  const model = { getLatestGate: vi.fn(), getLatestSucceededOutput: vi.fn() };
  const ticketsService: TicketsService = new TicketsService(
    model as unknown as TicketsModel,
    {} as KafkaProducer,
  );
  const context: RequestContext = { [Headers.X_REQUEST_ID]: randomUUID() };
  const ticket: Ticket = buildTicket({
    title: 'Remove the legacy checkout flag',
    description: 'The flag has been fully rolled out since March.',
    dod: ['The flag is removed', 'The config is cleaned up'],
  });
  const task: string = [
    '# Remove the legacy checkout flag',
    'The flag has been fully rolled out since March.',
    '## Done when\n\n- The flag is removed\n- The config is cleaned up',
  ].join('\n\n');

  // NOTE: the agent pod's request for `runId`, with the ticket ticketById read
  function requestFor(read: Ticket, runId: string): Context {
    const ctx = { context, state: { ticket: read }, params: { id: read.id, run_id: runId } };

    return ctx as unknown as Context;
  }

  function inputOf(run: StationRecord, changes: Partial<Ticket> = {}): Promise<RunInput> {
    const read: Ticket = { ...ticket, ...changes, stations: [run] };

    return ticketsService.getRunInput(requestFor(read, run.id));
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should build a plan run task from the ticket', async function () {
    const run: StationRecord = buildRun({ name: 'plan' });
    const expected: PlanRunInput = { task };

    const input: RunInput = await inputOf(run);

    expect(input).toEqual(expected);
    expect(model.getLatestGate).toHaveBeenCalledWith(
      ticket.id,
      'plan_approval',
      'changes_requested',
    );
  });

  it('should add the comment of a plan approval that asked for changes', async function () {
    const run: StationRecord = buildRun({ name: 'plan', attempt: 2 });
    const comment: string = 'Keep the flag in the admin panel.';
    const expected: PlanRunInput = {
      task: `${task}\n\n## Changes requested on the last plan\n\n${comment}`,
    };

    model.getLatestGate.mockResolvedValue({ comment });

    const input: RunInput = await inputOf(run);

    expect(input).toEqual(expected);
  });

  it.each([
    { name: 'code', station: 'build', from: 'plan' },
    { name: 'review', station: 'review', from: 'build' },
  ] as const)(
    'should give a $name run the latest succeeded $from output',
    async function ({ station, from }) {
      const run: StationRecord = buildRun({ name: station });
      const output: Record<string, unknown> = { status: 'succeeded', result: { from } };

      model.getLatestSucceededOutput.mockResolvedValue(output);

      const input: RunInput = await inputOf(run);

      expect(input).toEqual(output);
      expect(model.getLatestSucceededOutput).toHaveBeenCalledWith(ticket.id, from);
    },
  );

  it('should give a code run after an earlier code run the plan plus the open PRs to fix', async function () {
    const run: StationRecord = buildRun({ name: 'build' });
    const plan: Record<string, unknown> = {
      status: 'succeeded',
      result: { repos: [], plan_md: 'x' },
    };
    const pr = (repo: string, number: number, state: string): Record<string, unknown> => ({
      repo,
      number,
      url: `https://github.com/${repo}/pull/${number}`,
      title: 't',
      draft: true,
      state,
    });
    const earlier: Record<string, unknown> = {
      status: 'succeeded',
      result: {
        branch: 'agent/code-1',
        pull_requests: [pr('acme/orders', 12, 'open'), pr('acme/web', 3, 'merged')],
      },
    };

    model.getLatestSucceededOutput.mockImplementation((_id: string, station: string) =>
      Promise.resolve(station === 'plan' ? plan : earlier),
    );

    const input: RunInput = await inputOf(run);

    expect(input).toEqual({
      status: 'succeeded',
      result: {
        repos: [],
        plan_md: 'x',
        fix: {
          branch: 'agent/code-1',
          pull_requests: [
            { repo: 'acme/orders', number: 12, url: 'https://github.com/acme/orders/pull/12' },
          ],
        },
      },
    });
    expect(model.getLatestSucceededOutput).toHaveBeenCalledWith(ticket.id, 'build');
  });

  it('should give a code run the plan as is when the earlier code run has no open PR', async function () {
    const run: StationRecord = buildRun({ name: 'build' });
    const plan: Record<string, unknown> = { status: 'succeeded', result: { plan_md: 'x' } };
    const earlier: Record<string, unknown> = {
      result: {
        branch: 'agent/code-1',
        pull_requests: [{ repo: 'acme/orders', number: 12, url: 'u', state: 'closed' }],
      },
    };

    model.getLatestSucceededOutput.mockImplementation((_id: string, station: string) =>
      Promise.resolve(station === 'plan' ? plan : earlier),
    );

    expect(await inputOf(run)).toEqual(plan);
  });

  it('should quietly give the code run of an R0 ticket, which skipped plan, the task', async function () {
    const run: StationRecord = buildRun({ name: 'build' });
    const expected: PlanRunInput = { task };

    model.getLatestSucceededOutput.mockResolvedValue(undefined);

    const input: RunInput = await inputOf(run, { risk: { level: 'R0' } });

    expect(input).toEqual(expected);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'R1', changes: { risk: { level: 'R1' } } },
    { name: 'R3', changes: { risk: { level: 'R3' } } },
    { name: 'no risk', changes: {} },
  ] as const)(
    'should give a code run on $name without a succeeded plan the task, and warn',
    async function ({ changes }) {
      const run: StationRecord = buildRun({ name: 'build' });
      const expected: PlanRunInput = { task };

      model.getLatestSucceededOutput.mockResolvedValue(undefined);

      const input: RunInput = await inputOf(run, changes);

      expect(input).toEqual(expected);
      expect(logger.warn).toHaveBeenCalledWith(
        { context, ticket_id: ticket.id, run_id: run.id },
        expect.any(String),
      );
    },
  );

  it('should answer not found for a review run with no succeeded code output', async function () {
    const run: StationRecord = buildRun({ name: 'review' });

    model.getLatestSucceededOutput.mockResolvedValue(undefined);

    await expect(inputOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has no input`));
  });

  it('should answer not found for a station no agent runs', async function () {
    const run: StationRecord = buildRun({ name: 'deploy' });

    await expect(inputOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has no input`));
  });

  it.each([
    { name: 'succeeded', status: 'succeeded' },
    { name: 'was incomplete', status: 'incomplete' },
    { name: 'failed', status: 'failed' },
  ] as const)('should answer not found for a run that $name', async function ({ status }) {
    const run: StationRecord = buildRun({ name: 'plan', status });

    await expect(inputOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has ended`));
  });

  it('should answer not found for a requested run of a cancelled ticket', async function () {
    const run: StationRecord = buildRun({ name: 'plan', status: 'requested' });

    await expect(inputOf(run, { status: 'cancelled' })).rejects.toEqual(
      new NotFoundError(`Ticket '${ticket.id}' was cancelled`),
    );

    expect(model.getLatestGate).not.toHaveBeenCalled();
  });

  it('should answer not found for a run of another ticket', async function () {
    const runId: string = randomUUID();
    const read: Ticket = { ...ticket, stations: [buildRun()] };

    await expect(ticketsService.getRunInput(requestFor(read, runId))).rejects.toEqual(
      new NotFoundError(`Run '${runId}' does not exist`),
    );
  });
});

describe('When listing tickets', function () {
  const list = vi.fn();
  const ticketsModel = { list } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(ticketsModel, {} as KafkaProducer);
  let pagination: Pagination;
  let filters: TicketFilters;
  let ctx: Context;
  let data: TicketSummary[];
  let total: number;

  beforeEach(function () {
    vi.resetAllMocks();

    pagination = { page: 3, limit: 2, offset: 4, sort: 'asc', sortBy: 'modified' };
    filters = { status: 'ready', user_id: randomUUID() };
    ctx = { state: { pagination } } as Context;
    data = [{ id: randomUUID() } as TicketSummary];
    total = 7;

    list.mockResolvedValue({ data, total });
  });

  it('should list with the filters and the pagination and build the metadata', async function () {
    const expected: TicketList = {
      metadata: { limit: pagination.limit, page: pagination.page, total },
      data,
    };

    expect(await ticketsService.listTickets(ctx, filters)).toEqual(expected);

    expect(list).toHaveBeenCalledWith(filters, pagination);
  });

  it('should put metadata before data', async function () {
    expect(Object.keys(await ticketsService.listTickets(ctx, filters))).toEqual([
      'metadata',
      'data',
    ]);
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    list.mockRejectedValue(err);

    await expect(ticketsService.listTickets(ctx, filters)).rejects.toBe(err);
  });
});

describe('When deleting a ticket', function () {
  const deleteById = vi.fn();
  const ticketsModel = { deleteById } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(ticketsModel, {} as KafkaProducer);
  let ticketId: string;

  beforeEach(function () {
    vi.resetAllMocks();

    ticketId = randomUUID();
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    deleteById.mockRejectedValue(err);

    await expect(ticketsService.deleteTicketById(ticketId)).rejects.toBe(err);

    expect(deleteById).toHaveBeenCalledWith(ticketId);
  });

  it('should reject with NotFoundError when no ticket was deleted', async function () {
    deleteById.mockResolvedValue(false);

    await expect(ticketsService.deleteTicketById(ticketId)).rejects.toEqual(
      new NotFoundError(`Ticket '${ticketId}' does not exist`),
    );
  });
});
