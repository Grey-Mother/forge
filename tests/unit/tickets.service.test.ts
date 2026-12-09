import { StationRequested, TicketSummary } from '../../src/servers/tickets/tickets.types';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Common, Headers } from '../../src/helpers/constants';
import { NotFoundError } from '../../src/helpers/errors';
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
  const input: Omit<StationRequested, 'run_id'> = {
    ticket_key: 'FAC-123',
    station: 'build',
    attempt: 2,
    repositories: ['ludeo/forge'],
  };
  const send = vi.fn();
  const producer = { send } as unknown as KafkaProducer;
  const ticketsService: TicketsService = new TicketsService({} as TicketsModel, producer);
  let requestId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    requestId = randomUUID();
    ctx = { context: { [Headers.X_REQUEST_ID]: requestId } } as Context;
  });

  it('should send the event keyed by ticket_key with the request id and the configured acks', async function () {
    const event: StationRequested = await ticketsService.publishStationRequested(ctx, input);

    expect(event).toEqual({ ...input, run_id: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      topic: env.KAFKA_STATION_REQUESTED_TOPIC,
      acks: env.KAFKA_ACKS,
      messages: [
        {
          key: input.ticket_key,
          value: JSON.stringify(event),
          headers: { [Headers.X_REQUEST_ID]: requestId },
        },
      ],
    });
    expect(logger.info).toHaveBeenCalledWith(
      {
        context: ctx.context,
        run_id: event.run_id,
        ticket_key: input.ticket_key,
        station: input.station,
        attempt: input.attempt,
      },
      expect.any(String),
    );
  });

  it('should generate a new run_id on every call', async function () {
    const first: StationRequested = await ticketsService.publishStationRequested(ctx, input);
    const second: StationRequested = await ticketsService.publishStationRequested(ctx, input);

    expect(second.run_id).not.toEqual(first.run_id);
  });

  it('should share one producer between concurrent calls', async function () {
    const calls: number = 5;
    const events: StationRequested[] = await Promise.all(
      Array.from({ length: calls }, () => ticketsService.publishStationRequested(ctx, input)),
    );

    expect(send).toHaveBeenCalledTimes(calls);
    expect(new Set(events.map((event) => event.run_id)).size).toBe(calls);
  });

  it('should send without the header when the request has no id', async function () {
    ctx = { context: {} } as Context;

    await ticketsService.publishStationRequested(ctx, input);

    expect(send.mock.calls[0][0].messages[0].headers).toEqual({});
  });

  it('should throw before sending an invalid event', async function () {
    const invalid = { ...input, attempt: 0 };

    await expect(ticketsService.publishStationRequested(ctx, invalid)).rejects.toBeInstanceOf(
      ZodError,
    );

    expect(send).not.toHaveBeenCalled();
  });

  it('should let a send error reach the caller', async function () {
    const err: Error = new Error('broker unavailable');
    send.mockRejectedValue(err);

    await expect(ticketsService.publishStationRequested(ctx, input)).rejects.toBe(err);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err, ticket_key: input.ticket_key, station: input.station }),
      expect.any(String),
    );
    expect(logger.info).not.toHaveBeenCalled();
  });
});

describe('When listing tickets', function () {
  const list = vi.fn();
  const count = vi.fn();
  const ticketsModel = { list, count } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(ticketsModel, {} as KafkaProducer);
  let data: TicketSummary[];
  let userId: string;
  let total: number;

  beforeEach(function () {
    vi.resetAllMocks();

    userId = randomUUID();
    data = [{ id: randomUUID() } as TicketSummary];
    total = 7;

    list.mockResolvedValue(data);
    count.mockResolvedValue(total);
  });

  it('should default to the first page, the default page size and newest first', async function () {
    const expected = { metadata: { limit: Common.DEFAULT_PAGE_SIZE, page: 1, total }, data };

    expect(await ticketsService.listTickets({})).toEqual(expected);

    expect(list).toHaveBeenCalledWith(
      {},
      { sort: '-created', page: 1, limit: Common.DEFAULT_PAGE_SIZE },
    );
    expect(count).toHaveBeenCalledWith({});
  });

  it('should page and count with the same filters', async function () {
    const filters = { status: 'ready', user_id: userId } as const;
    const paging = { sort: 'modified', page: 3, limit: 2 } as const;
    const expected = { metadata: { limit: paging.limit, page: paging.page, total }, data };

    expect(await ticketsService.listTickets({ ...filters, ...paging })).toEqual(expected);

    expect(list).toHaveBeenCalledWith(filters, paging);
    expect(count).toHaveBeenCalledWith(filters);
  });

  it('should put metadata before data', async function () {
    expect(Object.keys(await ticketsService.listTickets({}))).toEqual(['metadata', 'data']);
  });

  it('should never ask for more than the maximum page size', async function () {
    const { metadata } = await ticketsService.listTickets({ limit: Common.MAX_PAGE_SIZE + 1 });

    expect(metadata).toEqual({ limit: Common.MAX_PAGE_SIZE, page: 1, total });
    expect(list).toHaveBeenCalledWith(
      {},
      { sort: '-created', page: 1, limit: Common.MAX_PAGE_SIZE },
    );
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    count.mockRejectedValue(err);

    await expect(ticketsService.listTickets({})).rejects.toBe(err);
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
