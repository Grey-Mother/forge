import { TicketFilters, TicketList, TicketSummary } from '../../src/servers/tickets/tickets.types';
import { PlanRunPrompt, RunPrompt, StationRecord } from '../../src/servers/tickets/tickets.types';
import { RunArtifact, StationRequested, Ticket } from '../../src/servers/tickets/tickets.types';
import { Artifact, CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { AttachedArtifact, PipelineTicket } from '../../src/servers/tickets/tickets.types';
import { buildPipelineTicket, buildRun, buildTicket } from '../utils/builders';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { GitHubClient } from '../../src/integrations/github/github.client';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { ConflictError, NotFoundError } from '../../src/helpers/errors';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { buildArtifact, buildArtifactInput } from '../utils/builders';
import { Artifacts, Headers } from '../../src/helpers/constants';
import { RequestContext } from '../../src/middlewares/context';
import { Pagination } from '../../src/middlewares/paginate';
import { logger } from '../../src/helpers/logger';
import { env } from '../../src/helpers/env';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';
import { ZodError } from 'zod';
import { Context } from 'koa';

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
  const ticketsService: TicketsService = new TicketsService(
    {} as TicketsModel,
    {} as ArtifactsModel,
    producer,
    {} as GitHubClient,
  );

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

describe('When getting the prompt of a run', function () {
  const model = { getLatestGate: vi.fn(), getLatestSucceededOutput: vi.fn() };
  const ticketsService: TicketsService = new TicketsService(
    model as unknown as TicketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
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

  function promptOf(run: StationRecord, changes: Partial<Ticket> = {}): Promise<RunPrompt> {
    const read: Ticket = { ...ticket, ...changes, stations: [run] };
    const ctx: Context = requestFor(read, run.id);
    const prompt: Promise<RunPrompt> = ticketsService.getRunPrompt(ctx);

    return prompt;
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should build a plan run task from the ticket', async function () {
    const run: StationRecord = buildRun({ name: 'plan' });
    const expected: PlanRunPrompt = { task };

    const prompt: RunPrompt = await promptOf(run);

    expect(prompt).toEqual(expected);
    expect(model.getLatestGate).toHaveBeenCalledWith(
      ticket.id,
      'plan_approval',
      'changes_requested',
    );
  });

  it('should add the comment of a plan approval that asked for changes', async function () {
    const run: StationRecord = buildRun({ name: 'plan', attempt: 2 });
    const comment: string = 'Keep the flag in the admin panel.';
    const expected: PlanRunPrompt = {
      task: `${task}\n\n## Changes requested on the last plan\n\n${comment}`,
    };

    model.getLatestGate.mockResolvedValue({ comment });

    const prompt: RunPrompt = await promptOf(run);

    expect(prompt).toEqual(expected);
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

      const prompt: RunPrompt = await promptOf(run);

      expect(prompt).toEqual(output);
      expect(model.getLatestSucceededOutput).toHaveBeenCalledWith(ticket.id, from);
    },
  );

  it('should quietly give the build run of an R0 ticket, which skipped plan, the task', async function () {
    const run: StationRecord = buildRun({ name: 'build' });
    const expected: PlanRunPrompt = { task };

    model.getLatestSucceededOutput.mockResolvedValue(undefined);

    const prompt: RunPrompt = await promptOf(run, { risk: { level: 'R0' } });

    expect(prompt).toEqual(expected);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'R1', changes: { risk: { level: 'R1' } } },
    { name: 'R3', changes: { risk: { level: 'R3' } } },
    { name: 'no risk', changes: {} },
  ] as const)(
    'should give a build run on $name without a succeeded plan the task, and warn',
    async function ({ changes }) {
      const run: StationRecord = buildRun({ name: 'build' });
      const expected: PlanRunPrompt = { task };

      model.getLatestSucceededOutput.mockResolvedValue(undefined);

      const prompt: RunPrompt = await promptOf(run, changes);

      expect(prompt).toEqual(expected);
      expect(logger.warn).toHaveBeenCalledWith(
        { context, ticket_id: ticket.id, run_id: run.id },
        expect.any(String),
      );
    },
  );

  it('should answer not found for a review run with no succeeded code output', async function () {
    const run: StationRecord = buildRun({ name: 'review' });

    model.getLatestSucceededOutput.mockResolvedValue(undefined);

    await expect(promptOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has no prompt`));
  });

  it('should answer not found for a station no agent runs', async function () {
    const run: StationRecord = buildRun({ name: 'deploy' });

    await expect(promptOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has no prompt`));
  });

  it.each([
    { name: 'succeeded', status: 'succeeded' },
    { name: 'was incomplete', status: 'incomplete' },
    { name: 'failed', status: 'failed' },
  ] as const)('should answer not found for a run that $name', async function ({ status }) {
    const run: StationRecord = buildRun({ name: 'plan', status });

    await expect(promptOf(run)).rejects.toEqual(new NotFoundError(`Run '${run.id}' has ended`));
  });

  it('should answer not found for a requested run of a cancelled ticket', async function () {
    const run: StationRecord = buildRun({ name: 'plan', status: 'requested' });

    await expect(promptOf(run, { status: 'cancelled' })).rejects.toEqual(
      new NotFoundError(`Ticket '${ticket.id}' was cancelled`),
    );

    expect(model.getLatestGate).not.toHaveBeenCalled();
  });

  it('should answer not found for a run of another ticket', async function () {
    const runId: string = randomUUID();
    const read: Ticket = { ...ticket, stations: [buildRun()] };
    const ctx: Context = requestFor(read, runId);

    await expect(ticketsService.getRunPrompt(ctx)).rejects.toEqual(
      new NotFoundError(`Run '${runId}' does not exist`),
    );
  });
});

describe('When listing tickets', function () {
  const list = vi.fn();
  const ticketsModel = { list } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
  );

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
  const getByIdForUpdate: Mock = vi.fn();
  const failOpenRuns: Mock = vi.fn();
  const deleteById: Mock = vi.fn();
  const locked: object = { getByIdForUpdate, failOpenRuns, deleteById };

  // NOTE: runs the work with the mocks, as the model bound to the transaction
  const transaction: Mock = vi.fn((work: (model: TicketsModel) => unknown) =>
    work(locked as TicketsModel),
  );

  const ticketsModel: TicketsModel = { transaction } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
  );

  let ticket: PipelineTicket;

  beforeEach(function () {
    vi.clearAllMocks();

    ticket = buildPipelineTicket({ stations: [buildRun({ status: 'running' })] });

    getByIdForUpdate.mockResolvedValue(ticket);
    deleteById.mockResolvedValue(true);
  });

  it('should lock the ticket, fail its open runs with reason ticket deleted, then delete it', async function () {
    await expect(ticketsService.deleteTicketById(ticket.id)).resolves.toBeUndefined();

    const [lockOrder]: number[] = getByIdForUpdate.mock.invocationCallOrder;
    const [failOrder]: number[] = failOpenRuns.mock.invocationCallOrder;
    const [deleteOrder]: number[] = deleteById.mock.invocationCallOrder;

    expect(transaction).toHaveBeenCalledOnce();
    expect(getByIdForUpdate).toHaveBeenCalledExactlyOnceWith(ticket.id, false);
    expect(failOpenRuns).toHaveBeenCalledExactlyOnceWith(ticket.id, 'ticket deleted');
    expect(deleteById).toHaveBeenCalledExactlyOnceWith(ticket.id);
    expect(lockOrder).toBeLessThan(failOrder);
    expect(failOrder).toBeLessThan(deleteOrder);
  });

  it('should let a database error reach the caller', async function () {
    const err: Error = new Error('connection terminated');
    deleteById.mockRejectedValue(err);

    await expect(ticketsService.deleteTicketById(ticket.id)).rejects.toBe(err);

    expect(deleteById).toHaveBeenCalledWith(ticket.id);
  });

  it('should reject with NotFoundError and change nothing when the ticket does not exist', async function () {
    getByIdForUpdate.mockResolvedValue(undefined);

    await expect(ticketsService.deleteTicketById(ticket.id)).rejects.toEqual(
      new NotFoundError(`Ticket '${ticket.id}' does not exist`),
    );

    expect(failOpenRuns).not.toHaveBeenCalled();
    expect(deleteById).not.toHaveBeenCalled();
  });
});

describe('When attaching an artifact to a ticket', function () {
  const getByIdForUpdate: Mock = vi.fn();
  const getById: Mock = vi.fn();
  const hasArtifact: Mock = vi.fn();
  const countArtifacts: Mock = vi.fn();
  const attachArtifact: Mock = vi.fn();
  const locked: object = {
    getByIdForUpdate,
    hasArtifact,
    countArtifacts,
    attachArtifact,
  };

  // NOTE: runs the work with the mocks, as the model bound to the transaction
  const transaction: Mock = vi.fn((work: (model: TicketsModel) => unknown) =>
    work(locked as TicketsModel),
  );

  const ticketsModel: TicketsModel = { transaction } as unknown as TicketsModel;
  const artifactsModel: ArtifactsModel = { getById } as unknown as ArtifactsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    artifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
  );

  let ticket: PipelineTicket;
  let artifact: Artifact;
  let userId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.clearAllMocks();

    userId = randomUUID();
    ticket = buildPipelineTicket();
    artifact = { id: randomUUID() } as Artifact;
    ctx = { params: { id: ticket.id }, get: () => userId } as unknown as Context;

    getByIdForUpdate.mockResolvedValue(ticket);
    getById.mockResolvedValue(artifact);
    hasArtifact.mockResolvedValue(false);
    countArtifacts.mockResolvedValue(0);
  });

  it('should lock the ticket, save the link for the user in X-User-Id and say it was created', async function () {
    const expected: AttachedArtifact = { artifact, created: true };

    const result: AttachedArtifact = await ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    expect(result).toEqual(expected);
    expect(getByIdForUpdate).toHaveBeenCalledWith(ticket.id, false);
    expect(attachArtifact).toHaveBeenCalledWith(ticket.id, artifact.id, userId);
  });

  it('should save the last link the limit allows', async function () {
    const expected: AttachedArtifact = { artifact, created: true };
    const last: number = Artifacts.MAX_PER_TICKET - 1;
    countArtifacts.mockResolvedValue(last);

    const result: AttachedArtifact = await ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    expect(result).toEqual(expected);
    expect(attachArtifact).toHaveBeenCalledTimes(1);
  });

  it('should say an artifact the ticket has was not created and save nothing, even at the limit', async function () {
    const expected: AttachedArtifact = { artifact, created: false };
    hasArtifact.mockResolvedValue(true);
    countArtifacts.mockResolvedValue(Artifacts.MAX_PER_TICKET);

    const result: AttachedArtifact = await ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    expect(result).toEqual(expected);
    expect(hasArtifact).toHaveBeenCalledWith(ticket.id, artifact.id);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should reject with ConflictError and save nothing when the ticket is full', async function () {
    const expected: ConflictError = new ConflictError(
      `Ticket '${ticket.id}' has ${Artifacts.MAX_PER_TICKET} artifacts`,
    );

    countArtifacts.mockResolvedValue(Artifacts.MAX_PER_TICKET);

    const result: Promise<AttachedArtifact> = ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    await expect(result).rejects.toEqual(expected);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should reject with NotFoundError when the ticket does not exist', async function () {
    const expected: NotFoundError = new NotFoundError(`Ticket '${ticket.id}' does not exist`);
    getByIdForUpdate.mockResolvedValue(undefined);

    const result: Promise<AttachedArtifact> = ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    await expect(result).rejects.toEqual(expected);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should reject with NotFoundError when the artifact does not exist', async function () {
    const expected: NotFoundError = new NotFoundError(`Artifact '${artifact.id}' does not exist`);
    getById.mockResolvedValue(undefined);

    const result: Promise<AttachedArtifact> = ticketsService.attachArtifact(ctx, {
      id: artifact.id,
    });

    await expect(result).rejects.toEqual(expected);
    expect(getById).toHaveBeenCalledWith(artifact.id);
    expect(attachArtifact).not.toHaveBeenCalled();
  });
});

describe('When removing an artifact from a ticket', function () {
  const detachArtifact: Mock = vi.fn();
  const ticketsModel: TicketsModel = { detachArtifact } as unknown as TicketsModel;
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
  );

  let artifactId: string;
  let ticketId: string;
  let ctx: Context;

  beforeEach(function () {
    vi.resetAllMocks();

    ticketId = randomUUID();
    artifactId = randomUUID();
    ctx = { params: { id: ticketId, artifact_id: artifactId } } as unknown as Context;
  });

  it('should delete the link of the ticket and the artifact in the path', async function () {
    detachArtifact.mockResolvedValue(true);

    const result: Promise<void> = ticketsService.detachArtifact(ctx);

    await expect(result).resolves.toBeUndefined();
    expect(detachArtifact).toHaveBeenCalledWith(ticketId, artifactId);
  });

  it('should reject with NotFoundError when the ticket does not have the artifact', async function () {
    const expected: NotFoundError = new NotFoundError(
      `Artifact '${artifactId}' is not attached to ticket '${ticketId}'`,
    );

    detachArtifact.mockResolvedValue(false);

    const result: Promise<void> = ticketsService.detachArtifact(ctx);

    await expect(result).rejects.toEqual(expected);
  });
});

describe('When saving the artifacts of a run report', function () {
  const createOrGet: Mock = vi.fn();
  const artifacts: Mock = vi.fn();
  const hasArtifact: Mock = vi.fn();
  const attachArtifact: Mock = vi.fn();
  const countArtifacts: Mock = vi.fn();
  const artifactsModel: ArtifactsModel = { createOrGet } as unknown as ArtifactsModel;
  const model: TicketsModel = {
    artifacts,
    hasArtifact,
    attachArtifact,
    countArtifacts,
  } as unknown as TicketsModel;

  const ticketsService: TicketsService = new TicketsService(
    {} as TicketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    {} as GitHubClient,
  );

  let item: CreateArtifactInput;
  let artifact: Artifact;
  let ticketId: string;

  beforeEach(function () {
    vi.resetAllMocks();

    ticketId = randomUUID();
    item = buildArtifactInput();
    artifact = buildArtifact(item);

    artifacts.mockReturnValue(artifactsModel);
    hasArtifact.mockResolvedValue(false);
    countArtifacts.mockResolvedValue(0);
  });

  it('should save a new artifact and attach it, both as the agent', async function () {
    createOrGet.mockResolvedValue(artifact);

    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, [item]);

    expect(saved).toEqual([{ id: artifact.id, ...item }]);
    expect(createOrGet).toHaveBeenCalledWith(item, Artifacts.AGENT_USER_ID);
    expect(attachArtifact).toHaveBeenCalledWith(ticketId, artifact.id, Artifacts.AGENT_USER_ID);
  });

  it('should attach the artifact that already has the url and answer it as saved', async function () {
    const sent: CreateArtifactInput = { ...item, name: 'Another name' };

    createOrGet.mockResolvedValue(artifact);

    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, [sent]);

    const { id, type, name, url }: Artifact = artifact;

    expect(saved).toEqual([{ id, type, name, url }]);
    expect(attachArtifact).toHaveBeenCalledWith(ticketId, id, Artifacts.AGENT_USER_ID);
  });

  it('should save no new link for an artifact the ticket already has', async function () {
    createOrGet.mockResolvedValue(artifact);
    hasArtifact.mockResolvedValue(true);

    await ticketsService.saveRunArtifacts(model, ticketId, [item]);

    expect(hasArtifact).toHaveBeenCalledWith(ticketId, artifact.id);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should save the items sorted by url, keeping the first of a repeated url, and answer each as saved', async function () {
    const later: CreateArtifactInput = { ...item, url: `https://b.example.com/${randomUUID()}` };
    const earlier: CreateArtifactInput = { ...item, url: `https://a.example.com/${randomUUID()}` };
    const repeat: CreateArtifactInput = { ...later, name: 'Repeat' };

    const earlierArtifact: Artifact = buildArtifact(earlier);
    const laterArtifact: Artifact = buildArtifact(later);

    createOrGet.mockResolvedValueOnce(earlierArtifact).mockResolvedValueOnce(laterArtifact);

    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, [
      later,
      earlier,
      repeat,
    ]);

    expect(createOrGet.mock.calls).toEqual([
      [earlier, Artifacts.AGENT_USER_ID],
      [later, Artifacts.AGENT_USER_ID],
    ]);
    expect(saved).toEqual([
      { id: laterArtifact.id, ...later },
      { id: earlierArtifact.id, ...earlier },
      { id: laterArtifact.id, ...later },
    ]);
  });

  it('should reject with ConflictError when the ticket is full', async function () {
    const expected: ConflictError = new ConflictError(
      `Ticket '${ticketId}' has ${Artifacts.MAX_PER_TICKET} artifacts`,
    );

    createOrGet.mockResolvedValue(artifact);
    countArtifacts.mockResolvedValue(Artifacts.MAX_PER_TICKET);

    const saved: Promise<RunArtifact[]> = ticketsService.saveRunArtifacts(model, ticketId, [item]);

    await expect(saved).rejects.toEqual(expected);
    expect(attachArtifact).not.toHaveBeenCalled();
  });

  it('should write nothing for an empty list', async function () {
    const saved: RunArtifact[] = await ticketsService.saveRunArtifacts(model, ticketId, []);

    expect(saved).toEqual([]);
    expect(createOrGet).not.toHaveBeenCalled();
    expect(attachArtifact).not.toHaveBeenCalled();
  });
});
