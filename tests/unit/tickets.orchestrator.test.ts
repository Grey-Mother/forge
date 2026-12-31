import { AgentStation, LinkedTicket, TicketStatus } from '../../src/servers/tickets/tickets.types';
import { Role } from '../../src/servers/users/users.types';
import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { buildArtifactSummary, buildImageInput, buildArtifact } from '../utils/builders';
import { ArtifactSummary, Artifact } from '../../src/servers/artifacts/artifacts.types';
import { McpServersService } from '../../src/servers/mcp-servers/mcp-servers.service';
import { McpServersModel } from '../../src/servers/mcp-servers/mcp-servers.model';
import {
  ReportedPullRequest,
  AttachArtifactInput,
  CreateTicketInput,
  MergedDelivery,
  UpdateTicketInput,
  DecideGateInput,
  PipelineTicket,
  PullRequestKey,
  RunReportBody,
  RunResource,
  RunArtifact,
  TicketState,
  RunSummary,
  RunReport,
  OpenGate,
  Recorded,
  Ticket,
  GateStatus,
  Gate,
  Risk,
  Run,
} from '../../src/servers/tickets/tickets.types';
import {
  buildPipelineTicket,
  buildPipeline,
  buildPullRequest,
  buildTicketInput,
  buildTicket,
  buildGate,
  buildRun,
} from '../utils/builders';
import { PullRequestReviews, PullRequestReview } from '../../src/integrations/github/github.types';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../src/helpers/errors';
import { buildReportedParts, buildReportedPart, buildPartRow } from '../utils/builders';
import { GATE_STATIONS, Artifacts, Headers, Slack } from '../../src/helpers/constants';
import { buildGitHubApps, ORGANIZATION, buildLinkedTicket } from '../utils/builders';
import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import type { GitHubApps } from '../../src/integrations/github/github.apps';
import { OverdueRun, RunEvent } from '../../src/servers/tickets/tickets.types';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { SlackClient } from '../../src/integrations/slack/slack.client';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { SlackMessage } from '../../src/integrations/slack/slack.types';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { PartRow } from '../../src/servers/tickets/tickets.types';
import { RequestContext } from '../../src/middlewares/context';
import { PullRequestChecks } from '../../src/integrations/github/github.types';
import { buildModelsService } from '../utils/models';
import { logger } from '../../src/helpers/logger';
import { randomUUID } from 'crypto';
import { AxiosError } from 'axios';
import { Context } from 'koa';
import { vi } from 'vitest';

const SWEEP_INTERVAL: number = 60_000;
const REQUESTED_TIMEOUT: number = 900_000;
const RUNNING_TIMEOUT: number = 3_600_000;
const MERGE_TIMEOUT: number = 300_000;
const CHECKS_TIMEOUT: number = 3_600_000;
const CHECKS_GRACE: number = 120_000;

// NOTE: a plain object, so a test sets the cap it needs; env.ts hard-exits without a .env
const env: Record<string, string | number | undefined> = vi.hoisted(() => ({
  RUN_SWEEP_INTERVAL: 60_000,
  RUN_REQUESTED_TIMEOUT: 900_000,
  RUN_RUNNING_TIMEOUT: 3_600_000,
  RUN_MERGE_TIMEOUT: 300_000,
  RUN_EVENTS_TTL_DAYS: 7,
  CHECKS_MAX_ROUNDS: 2,
  CHECKS_TIMEOUT: 3_600_000,
  CHECKS_GRACE: 120_000,
  CONFLICTS_MAX_ROUNDS: 2,
  REVIEW_MAX_ROUNDS: 2,
}));

vi.mock('../../src/helpers/env', () => ({ env }));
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
    fillRun: vi.fn(),
    createGate: vi.fn(),
    listOverdueRuns: vi.fn(),
    upsertPullRequests: vi.fn(),
    updateRisk: vi.fn(),
    updateRepositories: vi.fn(),
    decideGate: vi.fn(),
    sendPlanComments: vi.fn(),
    listMergePending: vi.fn(),
    touch: vi.fn(),
    saveDelivery: vi.fn(),
    getPullRequest: vi.fn(),
    listPullRequests: vi.fn(),
    setMerged: vi.fn(),
    listHeldByLiveTickets: vi.fn(),
    getRunOutcome: vi.fn(),
    update: vi.fn(),
    setRank: vi.fn(),
    getById: vi.fn(),
    saveLateOutput: vi.fn(),
    getCost: vi.fn(),
    raiseCostCap: vi.fn(),
    listChecksPending: vi.fn(),
    listMergeable: vi.fn(),
    listGates: vi.fn(),
    listArtifacts: vi.fn(),
    getRunCreated: vi.fn(),
    listOpenCodeReviews: vi.fn(),
    setApproved: vi.fn(),
    clearApproved: vi.fn(),
    setChecks: vi.fn(),
    setConflict: vi.fn(),
    clearConflict: vi.fn(),
    setChecksRounds: vi.fn(),
    setPipeline: vi.fn(),
    clearPendingChecks: vi.fn(),
    getRunLog: vi.fn(),
    markHasEvents: vi.fn(),
    insertRunEvents: vi.fn(),
    deleteRunEvents: vi.fn(),
    listWaitsFor: vi.fn(),
    replaceWaits: vi.fn(),
    attachArtifact: vi.fn(),
    attachArtifacts: vi.fn(),
    findLinked: vi.fn(),
    hasParts: vi.fn(),
    listParts: vi.fn(),
    listProposedRows: vi.fn(),
    listOpenParents: vi.fn(),
    settings: vi.fn(),
    getCreatorToken: vi.fn(),
    savePlanProblem: vi.fn(),
  };
  const publishStationRequested = vi.fn();
  const saveRunArtifacts = vi.fn();
  // NOTE: the pull request a build run reports by default, and a review's approval of it
  const reportedPull: ReportedPullRequest = {
    repository: 'Grey-Mother/forge',
    number: 87,
    url: 'https://github.com/Grey-Mother/forge/pull/87',
  };
  const approve: Record<string, unknown> = {
    repository: 'Grey-Mother/forge',
    number: 87,
    verdict: 'approve',
  };

  const pullRequests = { merge: vi.fn(), close: vi.fn() };
  const github = {
    getChecks: vi.fn(),
    getReviews: vi.fn(),
    getPullRequest: vi.fn(),
    getBotLogin: vi.fn(),
    markReadyForReview: vi.fn(),
  };
  // NOTE: whether the budget holds requested runs; not held unless a test says so
  const budget = { isHeld: vi.fn() };
  // NOTE: the pipeline forge loaded, which a new ticket is stamped with
  const loaded: Pipeline = buildPipeline();
  let orchestrator: TicketsService;

  // NOTE: the orchestrator's code now lives in TicketsService; the name keeps the cases unchanged
  type TicketsOrchestrator = TicketsService;

  // NOTE: the request of a run's pod, or of the person who creates a ticket
  function requestFor(ticketId: string = randomUUID(), runId: string = randomUUID()): Context {
    const ctx = {
      context,
      params: { id: ticketId, run_id: runId },
      state: { user: { role: 'approver' } },
      get: () => userId,
    };

    return ctx as unknown as Context;
  }

  // NOTE: the request of a person who decides a gate
  function decisionFor(gate: Gate): Context {
    const ctx = { context, params: { id: gate.id }, state: { gate }, get: () => userId };

    return ctx as unknown as Context;
  }

  function report(ticket: PipelineTicket, run: Run, body: RunReportBody): Promise<Recorded> {
    return orchestrator.reportRun(requestFor(ticket.id, run.id), body);
  }

  // NOTE: the ticket the model reads under the lock, and its run as the update answers it
  function reads(ticket: PipelineTicket): void {
    model.getByIdForUpdate.mockResolvedValue(ticket);
    model.updateRun.mockImplementation(async (id: string, { status }: RunReport) => ({
      ...ticket.runs.find((run) => run.id === id),
      status,
    }));
  }

  // NOTE: a TicketsService on the mocked model, with its publish, artifact and GitHub calls mocked
  function wire(slack?: SlackClient): TicketsService {
    const ticketsModel: TicketsModel = model as unknown as TicketsModel;
    const wired: TicketsService = new TicketsService(
      ticketsModel,
      {} as ArtifactsModel,
      {} as KafkaProducer,
      { ...buildGitHubApps(), of: () => github } as unknown as GitHubApps,
      loaded,
      budget as unknown as BudgetService,
      new AiCredentialsService({} as AiCredentialsModel),
      new McpServersService({} as McpServersModel),
      buildModelsService(loaded),
      slack,
    );

    wired.publishStationRequested = publishStationRequested;
    wired.saveRunArtifacts = saveRunArtifacts;
    wired['pullRequestsMerge'] = pullRequests.merge;
    wired['pullRequestsClose'] = pullRequests.close;

    return wired;
  }

  function toRecord({ id, station, status, attempt, created }: Run): RunSummary {
    return { id, station, status, attempt, created: new Date(created).toISOString() };
  }

  beforeEach(function () {
    vi.resetAllMocks();

    orchestrator = wire();

    model.transaction.mockImplementation((work) => work(model));
    budget.isHeld.mockResolvedValue(false);
    model.listMergePending.mockResolvedValue([]);
    model.listChecksPending.mockResolvedValue([]);
    model.listMergeable.mockResolvedValue([]);
    model.listGates.mockResolvedValue([]);
    model.listArtifacts.mockResolvedValue([]);
    model.listWaitsFor.mockResolvedValue([]);
    model.listParts.mockResolvedValue([]);
    model.listProposedRows.mockResolvedValue([]);
    model.listOpenParents.mockResolvedValue([]);
    model.getRunCreated.mockResolvedValue(1);
    github.getBotLogin.mockResolvedValue('forge[bot]');
    model.listOpenCodeReviews.mockResolvedValue([]);
    model.upsertPullRequests.mockResolvedValue([]);
    model.listHeldByLiveTickets.mockResolvedValue([]);
    model.getRunOutcome.mockResolvedValue({ output: null, reason: null });
    saveRunArtifacts.mockResolvedValue([]);
    // NOTE: the run's pull request, merged by the time a merge reads it
    model.listPullRequests.mockResolvedValue([buildPullRequest({ merged: Date.now() })]);
    pullRequests.merge.mockResolvedValue(true);
    model.createRun.mockImplementation(async (_ticketId, _ticketKey, station, attempt) =>
      buildRun({ station, attempt }),
    );
    model.updateRun.mockImplementation(async (id, { status }) => buildRun({ id, status }));
    model.updateState.mockImplementation(
      async (id: string, { status, station }: TicketState, runs: Run[]) =>
        buildTicket({ id, status, station, runs: runs.map(toRecord) }),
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
      const run: Run = buildRun({ station: 'plan', attempt: 1 });
      const started: Ticket = buildTicket({ id: saved.id, runs: [toRecord(run)] });

      model.create.mockResolvedValue(saved);
      model.createRun.mockResolvedValue(run);
      model.updateState.mockResolvedValue(started);

      const ticket: Ticket = await orchestrator.create(requestFor(), input);

      expect(ticket).toEqual(started);
      expect(model.create).toHaveBeenCalledWith(
        { ...input, organization: ORGANIZATION },
        userId,
        loaded,
      );
      expect(model.createRun).toHaveBeenCalledWith(saved.id, saved.key, 'plan', 1, undefined);
      expect(model.updateState).toHaveBeenCalledWith(
        saved.id,
        { status: 'in_progress', station: 'plan' },
        [run],
        expect.any(Number),
      );
      expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(context, {
        run_id: run.id,
        ticket_id: started.id,
        ticket_key: started.key,
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: started.repositories,
        organization: started.organization,
      });
    });

    it('should save the ticket under the organization it names, in lower case', async function () {
      model.create.mockResolvedValue(buildPipelineTicket({ status: 'ready', station: 'intake' }));

      await orchestrator.create(requestFor(), { ...input, organization: 'Grey-Mother' });

      expect(model.create).toHaveBeenCalledExactlyOnceWith(
        { ...input, organization: ORGANIZATION },
        userId,
        loaded,
      );
    });

    it('should refuse with 400 an organization forge has no GitHub App for, and save nothing', async function () {
      const creating: Promise<Ticket> = orchestrator.create(requestFor(), {
        ...input,
        repositories: [],
        organization: 'acme',
      });

      await expect(creating).rejects.toEqual(
        new BadRequestError("'acme' is not an organization forge is connected to: grey-mother"),
      );

      expect(model.create).not.toHaveBeenCalled();
    });

    it("should refuse with 400 a repository of another organization than the ticket's, and save nothing", async function () {
      const creating: Promise<Ticket> = orchestrator.create(requestFor(), {
        ...input,
        repositories: ['Grey-Mother/forge', 'acme/billing', 'Acme/web'],
      });

      await expect(creating).rejects.toEqual(
        new BadRequestError(
          "The ticket belongs to the organization 'grey-mother', so it cannot take a repository of another: acme/billing, Acme/web",
        ),
      );

      expect(model.create).not.toHaveBeenCalled();
    });

    it('should save the ticket as anonymous when the request names no user', async function () {
      const ctx = { context, params: {}, get: () => '' } as unknown as Context;

      model.create.mockResolvedValue(buildPipelineTicket({ status: 'ready', station: 'intake' }));

      await orchestrator.create(ctx, input);

      expect(model.create).toHaveBeenCalledExactlyOnceWith(
        { ...input, organization: ORGANIZATION },
        'anonymous',
        loaded,
      );
    });

    it.each([
      { name: 'plan without repositories', repositories: [], station: 'plan' },
      { name: 'plan with them', repositories: ['Grey-Mother/forge'], station: 'plan' },
    ])('should start an R0 ticket at $name', async function ({ repositories, station }) {
      const saved: PipelineTicket = buildPipelineTicket({
        status: 'ready',
        station: 'intake',
        risk: { level: 'R0' },
        repositories,
      });

      model.create.mockResolvedValue(saved);

      await orchestrator.create(requestFor(), input);

      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        saved.id,
        saved.key,
        station,
        1,
        undefined,
      );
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
      const run: Run = buildRun({ station: 'plan', attempt: 1 });
      const overdue: Run = { ...run, created: Date.now() - 2 * REQUESTED_TIMEOUT };

      model.create.mockResolvedValue(saved);
      model.createRun.mockResolvedValueOnce(run);
      publishStationRequested.mockRejectedValueOnce(new Error('broker unavailable'));

      const ticket: Ticket = await orchestrator.create(requestFor(), input);

      model.listOverdueRuns.mockResolvedValue([{ id: run.id, ticket_id: ticket.id }]);
      model.getByIdForUpdate.mockResolvedValue(
        buildPipelineTicket({ id: ticket.id, key: ticket.key, runs: [overdue] }),
      );

      await orchestrator.sweep();

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        {
          status: 'failed',
          reason: 'timeout',
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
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

  describe('When saving a ticket to the backlog', function () {
    it('should save it ready at intake, with no run, and publish nothing', async function () {
      const input: CreateTicketInput = { ...buildTicketInput(), status: 'ready' };
      const saved: PipelineTicket = buildPipelineTicket({ status: 'ready', station: 'intake' });
      const { runs: _runs, copy: _copy, checks_rounds: _rounds, ...fields }: PipelineTicket = saved;

      model.create.mockResolvedValue(saved);

      const ticket: Ticket = await orchestrator.create(requestFor(), input);

      expect(ticket).toEqual({
        ...fields,
        runs: [],
        gates: [],
        pull_requests: [],
        artifacts: [],
        waits_for: [],
        waited_for_by: [],
        cost_usd: 0,
      });
      expect(model.create).toHaveBeenCalledExactlyOnceWith(
        { ...input, organization: ORGANIZATION },
        userId,
        loaded,
      );
      expect(model.createRun).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        { context, ticket_id: saved.id, ticket_key: saved.key },
        'Saved a ticket to the backlog',
      );
    });
  });

  describe('When a ticket changes station', function () {
    it('should put it at the top of its new column', async function () {
      const ticket: PipelineTicket = buildPipelineTicket({ status: 'ready', station: 'intake' });
      const now: number = Date.parse('2026-12-15T09:00:00.000Z');

      vi.useFakeTimers({ now, toFake: ['Date'] });
      model.create.mockResolvedValue(ticket);

      try {
        await orchestrator.create(requestFor(), buildTicketInput());
      } finally {
        vi.useRealTimers();
      }

      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        expect.objectContaining({ station: 'plan' }),
        expect.any(Array),
        -now,
      );
    });

    it('should keep its rank when it stays at its station', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R2' },
        rank: 42.5,
        runs: [run],
      });

      reads(ticket);

      await report(ticket, run, { status: 'succeeded' });

      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'waiting', station: 'plan', risk: 'R2' },
        expect.any(Array),
        42.5,
      );
    });
  });

  describe('When a person updates a ticket', function () {
    interface RiskChange {
      name: string;
      current?: Risk;
      risk: Risk;
    }

    interface LoweredRisk extends RiskChange {
      from: string;
    }

    interface ClosedTicket {
      status: 'done' | 'cancelled';
    }

    // NOTE: the ticket the model reads under the lock, and the ticket its update answers
    function locks(overrides: Partial<PipelineTicket> = {}): PipelineTicket {
      const ticket: PipelineTicket = buildPipelineTicket(overrides);

      model.getByIdForUpdate.mockResolvedValue(ticket);
      model.update.mockResolvedValue(buildTicket({ id: ticket.id }));

      return ticket;
    }

    function update(ticket: PipelineTicket, input: UpdateTicketInput): Promise<Ticket> {
      return orchestrator.update(requestFor(ticket.id), input);
    }

    it('should save the edits and answer the ticket as the model reads it after', async function () {
      const ticket: PipelineTicket = locks();
      const input: UpdateTicketInput = { title: 'New title', tags: ['cleanup'], rank: 1.5 };

      const updated: Ticket = await update(ticket, input);
      const saved: Ticket = await model.update.mock.results[0].value;

      expect(updated).toEqual(saved);
      expect(model.getByIdForUpdate).toHaveBeenCalledExactlyOnceWith(ticket.id, false);
      expect(model.update).toHaveBeenCalledExactlyOnceWith(ticket.id, input);
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it.each<{ parts_paused: boolean }>([{ parts_paused: true }, { parts_paused: false }])(
      'should save parts_paused $parts_paused on an epic',
      async function (input) {
        const ticket: PipelineTicket = locks();

        model.hasParts.mockResolvedValue(true);

        await update(ticket, input);

        expect(model.hasParts).toHaveBeenCalledExactlyOnceWith(ticket.id);
        expect(model.update).toHaveBeenCalledExactlyOnceWith(ticket.id, input);
      },
    );

    it('should answer an epic with its tasks, as the ticket read does', async function () {
      const ticket: PipelineTicket = locks();
      const part: PartRow = buildPartRow(ticket.id);

      model.listParts.mockResolvedValue([part]);

      const updated: Ticket = await update(ticket, { title: 'New title' });

      expect(model.listParts).toHaveBeenCalledExactlyOnceWith([ticket.id]);
      expect(updated.parts_progress?.total).toBe(1);
      expect(updated.parts).toMatchObject([{ id: part.id, number: part.number }]);
    });

    it('should refuse with 409 to pause a ticket without tasks, and save nothing', async function () {
      const ticket: PipelineTicket = locks();

      model.hasParts.mockResolvedValue(false);

      await expect(update(ticket, { title: 'New title', parts_paused: true })).rejects.toEqual(
        new ConflictError(`Ticket '${ticket.id}' has no parts; only an epic can be paused`),
      );

      expect(model.update).not.toHaveBeenCalled();
    });

    it("should refuse with 400 a repository of another organization than the ticket's, and save nothing", async function () {
      const ticket: PipelineTicket = locks();
      const updating: Promise<Ticket> = update(ticket, {
        repositories: ['grey-mother/agent', 'acme/billing'],
      });

      await expect(updating).rejects.toEqual(
        new BadRequestError(
          "The ticket belongs to the organization 'grey-mother', so it cannot take a repository of another: acme/billing",
        ),
      );

      expect(model.update).not.toHaveBeenCalled();
    });

    it("should take repositories of the ticket's organization in any letters", async function () {
      const ticket: PipelineTicket = locks();
      const input: UpdateTicketInput = { repositories: ['GREY-MOTHER/agent'] };

      await update(ticket, input);

      expect(model.update).toHaveBeenCalledExactlyOnceWith(ticket.id, input);
    });

    const kept: RiskChange[] = [
      { name: 'raises it without a reason', current: { level: 'R1' }, risk: { level: 'R2' } },
      { name: 'keeps it without a reason', current: { level: 'R1' }, risk: { level: 'R1' } },
      {
        name: 'lowers it with a reason',
        current: { level: 'R2' },
        risk: { level: 'R1', reason: 'Copy only' },
      },
      { name: 'sets R3 on an unset risk', current: undefined, risk: { level: 'R3' } },
    ];

    it.each(kept)('should save a risk when a person $name', async function ({ current, risk }) {
      const ticket: PipelineTicket = locks({ risk: current });

      await update(ticket, { risk });

      expect(model.update).toHaveBeenCalledExactlyOnceWith(ticket.id, { risk });
    });

    const lowered: LoweredRisk[] = [
      { name: 'a lower level', current: { level: 'R2' }, risk: { level: 'R1' }, from: 'R2' },
      {
        name: 'a level under an unset risk',
        current: undefined,
        risk: { level: 'R0' },
        from: 'R3',
      },
    ];

    it.each(lowered)(
      'should refuse $name without a reason, and save nothing',
      async function ({ current, risk, from }) {
        const ticket: PipelineTicket = locks({ risk: current });

        await expect(update(ticket, { risk, title: 'New title' })).rejects.toEqual(
          new BadRequestError(`Lowering the risk from ${from} to ${risk.level} needs a reason`),
        );
        expect(model.update).not.toHaveBeenCalled();
      },
    );

    const closed: ClosedTicket[] = [{ status: 'done' }, { status: 'cancelled' }];

    it.each(closed)(
      'should save only a new rank on a $status ticket, and refuse any other field',
      async function ({ status }) {
        const ticket: PipelineTicket = locks({ status, station: 'deploy' });

        await update(ticket, { rank: 3 });

        expect(model.update).toHaveBeenCalledExactlyOnceWith(ticket.id, { rank: 3 });

        model.update.mockClear();

        await expect(update(ticket, { rank: 3, title: 'New title' })).rejects.toEqual(
          new ConflictError(`Ticket '${ticket.id}' is ${status}; only its rank can change`),
        );
        expect(model.update).not.toHaveBeenCalled();
      },
    );

    it('should log who changed which fields, and the risk it changed from and to', async function () {
      const ticket: PipelineTicket = locks({ risk: { level: 'R2' } });
      const input: UpdateTicketInput = {
        title: 'New title',
        risk: { level: 'R1', reason: 'Copy only' },
      };

      await update(ticket, input);

      expect(logger.info).toHaveBeenCalledWith(
        {
          context,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          fields: ['title', 'risk'],
          risk_from: 'R2',
          risk_to: 'R1',
          risk_reason: 'Copy only',
        },
        'A person updated a ticket',
      );
    });

    it('should refuse to cancel a ticket while forge merges it, and change nothing', async function () {
      const reviewed: Run = buildRun({ station: 'review', status: 'succeeded' });
      const ticket: PipelineTicket = locks({
        status: 'in_progress',
        station: 'review',
        runs: [reviewed],
      });

      await expect(update(ticket, { status: 'cancelled' })).rejects.toEqual(
        new ConflictError(
          `Ticket '${ticket.id}' is merging; it cannot be cancelled until the merge ends`,
        ),
      );
      expect(model.updateState).not.toHaveBeenCalled();
      expect(pullRequests.close).not.toHaveBeenCalled();
    });

    it('should refuse to cancel a ticket with a merged pull request, and change nothing', async function () {
      const ticket: PipelineTicket = locks({ status: 'waiting', station: 'review' });

      await expect(update(ticket, { status: 'cancelled' })).rejects.toEqual(
        new ConflictError(
          `Ticket '${ticket.id}' has a merged pull request; it cannot be cancelled`,
        ),
      );
      expect(model.updateState).not.toHaveBeenCalled();
      expect(pullRequests.close).not.toHaveBeenCalled();
    });

    it('should answer not found for a ticket that does not exist', async function () {
      const ticket: PipelineTicket = locks();

      model.getByIdForUpdate.mockResolvedValue(undefined);

      await expect(update(ticket, { title: 'New title' })).rejects.toEqual(
        new NotFoundError(`Ticket '${ticket.id}' does not exist`),
      );
    });

    it('should start an R0 ticket with repositories at plan', async function () {
      const ticket: PipelineTicket = locks({
        status: 'ready',
        station: 'intake',
        risk: { level: 'R0' },
        repositories: ['Grey-Mother/forge'],
      });

      await update(ticket, { status: 'in_progress' });

      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'plan',
        1,
        undefined,
      );
    });

    it('should start a backlog ticket on the loaded pipeline, saved before its run', async function () {
      const ticket: PipelineTicket = locks({ status: 'ready', station: 'intake' });

      await update(ticket, { status: 'in_progress' });

      expect(model.setPipeline).toHaveBeenCalledExactlyOnceWith(ticket.id, loaded);
      expect(model.setPipeline.mock.invocationCallOrder[0]).toBeLessThan(
        model.createRun.mock.invocationCallOrder[0],
      );
    });

    it.each<{ name: string; overrides: Partial<PipelineTicket>; input: UpdateTicketInput }>([
      {
        name: 'a backlog ticket that is only edited',
        overrides: { status: 'ready', station: 'intake' },
        input: { title: 'New title' },
      },
      {
        name: 'a stopped ticket that is tried again',
        overrides: { status: 'failed', station: 'build' },
        input: { status: 'in_progress' },
      },
      {
        name: 'a task of an epic',
        overrides: { status: 'ready', station: 'intake', parent_id: randomUUID() },
        input: { status: 'in_progress' },
      },
      {
        name: 'a ticket that already has the loaded pipeline',
        overrides: { status: 'ready', station: 'intake', copy: loaded },
        input: { status: 'in_progress' },
      },
    ])('should keep the pipeline copy of $name', async function ({ overrides, input }) {
      const ticket: PipelineTicket = locks(overrides);

      await update(ticket, input);

      expect(model.setPipeline).not.toHaveBeenCalled();
    });

    describe('When the loaded pipeline has no gates for a risk that had them', function () {
      const gated: Pipeline = buildPipeline({
        risks: { ...loaded.risks, R0: { gates: ['plan_approval', 'code_review'] } },
      });

      function startAs(role: Role, ticket: PipelineTicket, risk?: Risk): Promise<Ticket> {
        const ctx: Context = requestFor(ticket.id);
        const input: UpdateTicketInput = { status: 'in_progress', ...(risk && { risk }) };

        ctx.state.user = { id: userId, email: 'dana@example.com', role };

        return orchestrator.update(ctx, input);
      }

      it('should refuse with 403 a start by a member, and save nothing', async function () {
        const ticket: PipelineTicket = locks({
          status: 'ready',
          station: 'intake',
          risk: { level: 'R0' },
          copy: gated,
        });

        await expect(startAs('member', ticket)).rejects.toEqual(
          new ForbiddenError(
            'Your role, member, cannot start a ticket with risk R0: nobody would approve the ticket before it merges',
          ),
        );

        expect(model.setPipeline).not.toHaveBeenCalled();
        expect(model.createRun).not.toHaveBeenCalled();
      });

      it('should let a member start it when the same request raises the risk to one with gates', async function () {
        const risk: Risk = { level: 'R2' };
        const ticket: PipelineTicket = locks({
          status: 'ready',
          station: 'intake',
          risk: { level: 'R0' },
          copy: gated,
        });

        await startAs('member', ticket, risk);

        expect(model.setPipeline).toHaveBeenCalledExactlyOnceWith(ticket.id, loaded);
        expect(model.update).toHaveBeenCalledExactlyOnceWith(ticket.id, { risk });
        expect(model.createRun).toHaveBeenCalledOnce();
      });

      it('should let an approver start it', async function () {
        const ticket: PipelineTicket = locks({
          status: 'ready',
          station: 'intake',
          risk: { level: 'R0' },
          copy: gated,
        });

        await startAs('approver', ticket);

        expect(model.setPipeline).toHaveBeenCalledExactlyOnceWith(ticket.id, loaded);
        expect(model.createRun).toHaveBeenCalledOnce();
      });
    });

    interface Unfinished {
      status: Exclude<TicketStatus, 'done'>;
      text: string;
    }

    const unfinished: Unfinished[] = [
      { status: 'ready', text: 'is not started yet' },
      { status: 'in_progress', text: 'is not done yet' },
      { status: 'waiting', text: 'is not done yet' },
      { status: 'failed', text: 'failed' },
      { status: 'cancelled', text: 'was cancelled' },
      { status: 'rolled_back', text: 'was rolled back' },
    ];

    it.each(unfinished)(
      'should not start a ticket that waits for a $status one, and say that it $text',
      async function ({ status, text }) {
        const ticket: PipelineTicket = locks({ status: 'ready', station: 'intake' });
        const done: LinkedTicket = buildLinkedTicket({ key: 'GM-5', status: 'done' });
        const waited: LinkedTicket = buildLinkedTicket({ status });
        const message: string = `The ticket was not started, as it waits for others: GM-6 ${text}`;

        model.listWaitsFor.mockResolvedValue([done, waited]);

        await expect(update(ticket, { status: 'in_progress' })).rejects.toMatchObject({
          statusCode: 409,
          message,
          fields: { unfinished: [waited] },
        });

        expect(model.update).not.toHaveBeenCalled();
        expect(model.createRun).not.toHaveBeenCalled();
      },
    );

    it('should name every unfinished ticket it waits for in one warning', async function () {
      const ticket: PipelineTicket = locks({ status: 'ready', station: 'intake' });
      const waited: LinkedTicket = buildLinkedTicket({ key: 'GM-6' });
      const done: LinkedTicket = buildLinkedTicket({ key: 'GM-7', status: 'done' });
      const failed: LinkedTicket = buildLinkedTicket({ key: 'GM-8', status: 'failed' });

      model.listWaitsFor.mockResolvedValue([waited, done, failed]);

      await expect(update(ticket, { status: 'in_progress' })).rejects.toMatchObject({
        message:
          'The ticket was not started, as it waits for others: GM-6 is not started yet, GM-8 failed',
        fields: { unfinished: [waited, failed] },
      });
    });

    it('should refuse with 400 a ticket to wait for that is deleted while it is linked', async function () {
      const ticket: PipelineTicket = locks({ status: 'ready', station: 'intake' });
      const waited: LinkedTicket = buildLinkedTicket();
      const err: Error = Object.assign(new Error('violates foreign key'), { code: '23503' });

      model.findLinked.mockResolvedValue([waited]);
      model.replaceWaits.mockRejectedValue(err);

      await expect(update(ticket, { waits_for: [waited.key] })).rejects.toEqual(
        new BadRequestError('A ticket to wait for does not exist anymore'),
      );

      expect(model.update).not.toHaveBeenCalled();
    });

    it.each([
      { station: 'build', status: 'incomplete' },
      { station: 'review', status: 'failed' },
    ] as const)(
      'should run $station again when it ended $status and the ticket waits with no gate',
      async function ({ station, status }) {
        const runs: Run[] = [buildRun({ station, status, attempt: 2 })];
        const ticket: PipelineTicket = locks({ status: 'waiting', station, runs });

        await update(ticket, { status: 'in_progress' });

        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          ticket.key,
          station,
          3,
          undefined,
        );
        expect(model.createGate).not.toHaveBeenCalled();
      },
    );

    it('should open a code review, and run nothing, when the review did not approve', async function () {
      const runs: Run[] = [buildRun({ station: 'review', status: 'succeeded' })];
      const ticket: PipelineTicket = locks({
        status: 'waiting',
        station: 'review',
        risk: { level: 'R0' },
        runs,
      });

      await update(ticket, { status: 'in_progress' });

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
      expect(model.createRun).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it('should save the edits, start the ticket with them, then save its rank again', async function () {
      const ticket: PipelineTicket = locks({ status: 'ready', station: 'intake' });
      const risk: Risk = { level: 'R0', reason: 'Copy only' };
      const input: UpdateTicketInput = { status: 'in_progress', risk, rank: 7 };
      const ranked: Ticket = buildTicket({ id: ticket.id });

      model.setRank.mockResolvedValue(ranked);

      await update(ticket, input);

      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'plan',
        1,
        undefined,
      );
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'in_progress', station: 'plan', risk: 'R0' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(model.update).toHaveBeenCalledExactlyOnceWith(ticket.id, { risk, rank: 7 });
      expect(model.setRank).toHaveBeenCalledExactlyOnceWith(ticket.id, 7);
      expect(model.getById).not.toHaveBeenCalled();
      expect(model.update.mock.invocationCallOrder[0]).toBeLessThan(
        model.updateState.mock.invocationCallOrder[0],
      );
      expect(model.updateState.mock.invocationCallOrder[0]).toBeLessThan(
        model.setRank.mock.invocationCallOrder[0],
      );
      expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(
        context,
        expect.objectContaining({ ticket_id: ticket.id, station: 'plan' }),
      );
    });

    it.each([
      { name: 'in progress', status: 'in_progress', station: 'plan' },
      { name: 'waiting at a gate', status: 'waiting', station: 'plan' },
      { name: 'done', status: 'done', station: 'deploy' },
      { name: 'cancelled', status: 'cancelled', station: 'plan' },
    ] as const)(
      'should refuse to start a ticket $name, and save none of the edits',
      async function ({ status, station }) {
        const { created }: Gate = buildGate();
        const gate: OpenGate = { id: randomUUID(), kind: 'plan_approval', created };
        const ticket: PipelineTicket = locks({
          status,
          station,
          ...(status === 'waiting' && { gate }),
        });

        await expect(update(ticket, { status: 'in_progress', rank: 2 })).rejects.toEqual(
          new ConflictError(
            `Ticket '${ticket.id}' is ${status} at ${station}; only a backlog or a stopped ticket can be started`,
          ),
        );
        expect(model.createRun).not.toHaveBeenCalled();
        expect(model.updateState).not.toHaveBeenCalled();
        expect(publishStationRequested).not.toHaveBeenCalled();
      },
    );

    it('should cancel a ticket at its gate: reject the gate, then close its pull requests', async function () {
      const gate: OpenGate = {
        id: randomUUID(),
        kind: 'code_review',
        created: buildGate().created,
      };

      const reviewed: Run = buildRun({ station: 'review', status: 'succeeded' });
      const ticket: PipelineTicket = locks({
        status: 'waiting',
        station: 'review',
        runs: [reviewed],
        gate,
      });

      model.decideGate.mockResolvedValue(buildGate({ id: gate.id, status: 'rejected' }));
      model.listPullRequests.mockResolvedValue([buildPullRequest()]);

      await update(ticket, { status: 'cancelled' });

      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'cancelled', station: 'review' },
        [reviewed],
        ticket.rank,
      );
      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
        gate.id,
        { status: 'rejected' },
        userId,
      );
      expect(model.updateRun).not.toHaveBeenCalled();
      expect(pullRequests.close).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ticket_id: ticket.id }),
        ticket.id,
      );
      expect(model.update.mock.invocationCallOrder[0]).toBeLessThan(
        pullRequests.close.mock.invocationCallOrder[0],
      );
    });

    it('should cancel a ticket with an open run: end the run as failed, reason cancelled', async function () {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = locks({ station: 'build', runs: [run] });

      model.listPullRequests.mockResolvedValue([]);

      await update(ticket, { status: 'cancelled' });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        { status: 'failed', reason: 'cancelled', finished: expect.any(Number) },
        expect.any(Number),
      );
      expect(model.decideGate).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'cancelled', station: 'build' },
        [run],
        ticket.rank,
      );
    });

    it('should cancel a backlog ticket, with no gate or run to close', async function () {
      const ticket: PipelineTicket = locks({ status: 'ready', station: 'intake' });

      model.listPullRequests.mockResolvedValue([]);

      await update(ticket, { status: 'cancelled' });

      expect(model.decideGate).not.toHaveBeenCalled();
      expect(model.updateRun).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'cancelled', station: 'intake' },
        [],
        ticket.rank,
      );
      expect(model.getById).toHaveBeenCalledExactlyOnceWith(ticket.id);
      expect(model.setRank).not.toHaveBeenCalled();
    });

    it.each([
      { status: 'done', station: 'deploy' },
      { status: 'cancelled', station: 'review' },
    ] as const)(
      'should refuse to cancel a $status ticket, and close nothing',
      async function ({ status, station }) {
        const ticket: PipelineTicket = locks({ status, station });

        await expect(update(ticket, { status: 'cancelled' })).rejects.toEqual(
          new ConflictError(
            `Ticket '${ticket.id}' is ${status} at ${station}; a done or cancelled ticket cannot be cancelled`,
          ),
        );
        expect(model.decideGate).not.toHaveBeenCalled();
        expect(model.updateRun).not.toHaveBeenCalled();
        expect(model.updateState).not.toHaveBeenCalled();
        expect(pullRequests.close).not.toHaveBeenCalled();
      },
    );
  });

  describe('When a run reports', function () {
    // NOTE: the run as a report answers it, with the reason and result its reports left
    function resourceOf(
      ticket: PipelineTicket,
      run: Run,
      error?: string,
      result?: Record<string, unknown>,
    ): RunResource {
      const resource: RunResource = {
        id: run.id,
        ticket_id: ticket.id,
        station: run.station,
        attempt: run.attempt,
        status: run.status,
        ...(error && { error }),
        ...(result && { result }),
        created: new Date(run.created).toISOString(),
        modified: new Date(run.modified).toISOString(),
      };

      return resource;
    }

    it('should move a requested run to running and nothing else', async function () {
      const run: Run = buildRun({ status: 'requested' });
      const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });

      reads(ticket);

      const reported: Recorded = await report(ticket, run, { status: 'running' });

      expect(reported).toEqual({
        run: resourceOf(ticket, { ...run, status: 'running' }),
        changed: true,
      });
      expect(model.getByIdForUpdate).toHaveBeenCalledWith(ticket.id, false);
      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        {
          status: 'running',
          started: expect.any(Number),
        },
        expect.any(Number),
      );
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
        const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });
        const output: Record<string, unknown> = { status: stored, result: { title: 'Plan' } };

        reads(ticket);
        model.getRunOutcome.mockResolvedValue({ output, reason: 'stored reason' });

        const reported: Recorded = await report(ticket, run, { status: stored });

        expect(reported).toEqual({
          run: resourceOf(ticket, run, 'stored reason', { title: 'Plan' }),
          changed: false,
        });
        expect(model.getRunOutcome).toHaveBeenCalledExactlyOnceWith(run.id);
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
          runs: [run],
        });

        reads(ticket);

        const reported: Recorded = await report(ticket, run, { status: reportedStatus });

        expect(reported).toEqual({ run: resourceOf(ticket, run), changed: false });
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

    it('should record a running report with nothing else', async function () {
      const run: Run = buildRun({ status: 'requested' });
      const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });

      reads(ticket);

      await report(ticket, run, { status: 'running', error: 'ignored' });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        {
          status: 'running',
          started: expect.any(Number),
        },
        expect.any(Number),
      );
    });

    it.each([
      {
        name: 'a running report',
        body: { status: 'running' },
        error: undefined,
        result: undefined,
      },
      {
        name: 'a failed report',
        body: { status: 'failed', error: 'clone failed', result: { log: 'x' } },
        error: 'clone failed',
        result: { log: 'x' },
      },
      {
        name: 'a report whose result is not an object',
        body: { status: 'incomplete', result: 'Plan' },
        error: undefined,
        result: undefined,
      },
      {
        name: 'a report whose result is a list',
        body: { status: 'incomplete', result: ['Plan'] },
        error: undefined,
        result: undefined,
      },
    ] as const)(
      'should answer $name with the run, its reason as error and its result',
      async function ({ body, error, result }) {
        const run: Run = buildRun({ station: 'plan', status: 'requested' });
        const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });

        reads(ticket);

        const reported: Recorded = await report(ticket, run, body);

        expect(reported.run).toEqual(
          resourceOf(ticket, { ...run, status: body.status }, error, result),
        );
      },
    );

    it('should keep the error of a failed run as its reason, cut to 2,000 characters', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });
      const body: RunReportBody = { status: 'failed', error: 'e'.repeat(3_000) };

      reads(ticket);

      await report(ticket, run, body);

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        {
          status: 'failed',
          output: body,
          reason: 'e'.repeat(2_000),
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
    });

    it('should give a succeeded run no reason, even with an error', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R2' },
        runs: [run],
      });
      const body: RunReportBody = { status: 'succeeded', error: 'a warning' };

      reads(ticket);

      await report(ticket, run, body);

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        {
          status: 'succeeded',
          output: body,
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
    });

    it('should drop U+0000 from the output document and the reason', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });
      const body: RunReportBody = {
        status: 'incomplete',
        error: 'stopped\u0000',
        result: { 'log\u0000': ['a\u0000b'] },
      };

      reads(ticket);

      await report(ticket, run, body);

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        {
          status: 'incomplete',
          output: { status: 'incomplete', error: 'stopped', result: { log: ['ab'] } },
          reason: 'stopped',
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
    });

    describe('with result.artifacts', function () {
      let item: AttachArtifactInput;
      let run: Run;

      beforeEach(function () {
        item = { id: randomUUID() };
        run = buildRun({ station: 'plan', status: 'running' });
      });

      it('should attach them before it updates the run, and store and answer each with its type and name', async function () {
        const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });
        const other: AttachArtifactInput = { id: randomUUID() };
        const body: RunReportBody = {
          status: 'succeeded',
          result: { title: 'Plan', artifacts: [item, other, item] },
        };
        const saved: RunArtifact[] = [
          { ...item, type: 'plan', name: 'Plan' },
          { ...other, type: 'design', name: 'Design' },
          { ...item, type: 'plan', name: 'Plan' },
        ];
        const result: Record<string, unknown> = { title: 'Plan', artifacts: saved };

        reads(ticket);
        saveRunArtifacts.mockResolvedValue(saved);

        const reported: Recorded = await report(ticket, run, body);

        const [saveOrder]: number[] = saveRunArtifacts.mock.invocationCallOrder;
        const [updateOrder]: number[] = model.updateRun.mock.invocationCallOrder;

        expect(saveRunArtifacts).toHaveBeenCalledExactlyOnceWith(model, ticket.id, [
          item.id,
          other.id,
          item.id,
        ]);
        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
          run.id,
          {
            status: 'succeeded',
            output: { ...body, result },
            finished: expect.any(Number),
          },
          expect.any(Number),
        );
        expect(saveOrder).toBeLessThan(updateOrder);
        expect(reported.run).toEqual(
          resourceOf(ticket, { ...run, status: 'succeeded' }, undefined, result),
        );
      });

      it('should store an empty list of artifacts as it was sent', async function () {
        const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });
        const body: RunReportBody = { status: 'succeeded', result: { artifacts: [] } };

        reads(ticket);

        await report(ticket, run, body);

        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
          run.id,
          {
            status: 'succeeded',
            output: body,
            finished: expect.any(Number),
          },
          expect.any(Number),
        );
      });

      it.each([
        { name: 'no result', result: undefined },
        { name: 'a result without artifacts', result: { title: 'Plan' } },
        { name: 'a result that is not an object', result: 'Plan' },
        { name: 'a result that is a list', result: ['Plan'] },
      ])('should save none for $name', async function ({ result }) {
        const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });

        reads(ticket);

        await report(ticket, run, { status: 'succeeded', result });

        expect(saveRunArtifacts).toHaveBeenCalledExactlyOnceWith(model, ticket.id, []);
      });

      it.each([
        { name: 'an empty list', count: 0 },
        { name: 'one artifact', count: 1 },
      ])(
        'should refuse a running report with $name, and record nothing',
        async function ({ count }) {
          const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });
          const artifacts: AttachArtifactInput[] = [item].slice(0, count);
          const expected: BadRequestError = new BadRequestError(
            'A running report cannot have result.artifacts',
          );

          reads(ticket);

          const reported: Promise<Recorded> = report(ticket, run, {
            status: 'running',
            result: { artifacts },
          });

          await expect(reported).rejects.toEqual(expected);
          expect(model.transaction).not.toHaveBeenCalled();
          expect(saveRunArtifacts).not.toHaveBeenCalled();
        },
      );

      it.each([
        { name: 'a cancelled ticket', stored: 'requested', ticketStatus: 'cancelled' },
        { name: 'a run that already ended', stored: 'failed', ticketStatus: 'in_progress' },
        { name: 'a repeated report', stored: 'succeeded', ticketStatus: 'in_progress' },
      ] as const)('should save nothing for $name', async function ({ stored, ticketStatus }) {
        const ignored: Run = buildRun({ status: stored });
        const ticket: PipelineTicket = buildPipelineTicket({
          status: ticketStatus,
          runs: [ignored],
        });

        reads(ticket);

        await report(ticket, ignored, { status: 'succeeded', result: { artifacts: [item] } });

        expect(saveRunArtifacts).not.toHaveBeenCalled();
      });

      it('should keep the run open when the ticket cannot take them', async function () {
        const ticket: PipelineTicket = buildPipelineTicket({ runs: [run] });
        const expected: ConflictError = new ConflictError(
          `Ticket '${ticket.id}' has ${Artifacts.MAX_PER_TICKET} artifacts`,
        );

        reads(ticket);
        saveRunArtifacts.mockRejectedValue(expected);

        const reported: Promise<Recorded> = report(ticket, run, {
          status: 'succeeded',
          result: { artifacts: [item] },
        });

        await expect(reported).rejects.toEqual(expected);
        expect(model.updateRun).not.toHaveBeenCalled();
        expect(model.updateState).not.toHaveBeenCalled();
        expect(publishStationRequested).not.toHaveBeenCalled();
      });

      it('should save them for a run of a done ticket, which is recorded without moving the ticket', async function () {
        const ticket: PipelineTicket = buildPipelineTicket({
          status: 'done',
          station: 'deploy',
          runs: [run],
        });

        const saved: RunArtifact[] = [{ ...item, type: 'plan', name: 'Plan' }];

        reads(ticket);
        saveRunArtifacts.mockResolvedValue(saved);

        const reported: Recorded = await report(ticket, run, {
          status: 'succeeded',
          result: { artifacts: [item] },
        });

        expect(reported).toEqual({
          run: resourceOf(ticket, { ...run, status: 'succeeded' }, undefined, { artifacts: saved }),
          changed: true,
        });
        expect(saveRunArtifacts).toHaveBeenCalledExactlyOnceWith(model, ticket.id, [item.id]);
        expect(model.updateState).not.toHaveBeenCalled();
      });
    });

    it.each([
      { name: 'succeeded', status: 'succeeded' },
      { name: 'failed', status: 'failed' },
    ] as const)(
      'should record a $name report on a run of a done ticket without moving the ticket',
      async function ({ status }) {
        const run: Run = buildRun({ station: 'review', status: 'running' });
        const ticket: PipelineTicket = buildPipelineTicket({
          status: 'done',
          station: 'deploy',
          runs: [run],
        });
        const output: Record<string, unknown> = { result: { reviews: [approve] } };

        reads(ticket);

        const reported: Recorded = await report(ticket, run, { ...output, status });

        expect(reported).toEqual({
          run: resourceOf(ticket, { ...run, status }, undefined, { reviews: [approve] }),
          changed: true,
        });
        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
          run.id,
          {
            status,
            output: { ...output, status },
            finished: expect.any(Number),
          },
          expect.any(Number),
        );
        expect(model.updateState).not.toHaveBeenCalled();
        expect(model.createRun).not.toHaveBeenCalled();
        expect(publishStationRequested).not.toHaveBeenCalled();
      },
    );

    it('should answer not found for a ticket that does not exist', async function () {
      const ticketId: string = randomUUID();

      model.getByIdForUpdate.mockResolvedValue(undefined);

      await expect(
        orchestrator.reportRun(requestFor(ticketId), { status: 'running' }),
      ).rejects.toEqual(new NotFoundError(`Ticket '${ticketId}' does not exist`));
    });

    it("should refuse a report on forge's own post to Slack", async function () {
      const run: Run = buildRun({ station: 'deploy', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'deploy', runs: [run] });

      reads(ticket);

      await expect(
        orchestrator.reportRun(requestFor(ticket.id, run.id), { status: 'failed' }),
      ).rejects.toEqual(new ConflictError(`Run '${run.id}' is forge's own; it takes no report`));
      expect(model.updateRun).not.toHaveBeenCalled();
    });

    it('should answer not found for a run the ticket does not have', async function () {
      const ticket: PipelineTicket = buildPipelineTicket({ runs: [buildRun()] });
      const runId: string = randomUUID();

      reads(ticket);

      await expect(
        orchestrator.reportRun(requestFor(ticket.id, runId), { status: 'running' }),
      ).rejects.toEqual(new NotFoundError(`Run '${runId}' does not exist`));
    });

    it('should log a pull request the build run took from an ended ticket', async function () {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'build', runs: [run] });
      const taken: PullRequestRow = buildPullRequest();
      const output: Record<string, unknown> = {
        status: 'succeeded',
        result: {
          pull_requests: [{ repository: taken.repository, number: taken.number, url: taken.url }],
        },
      };

      reads(ticket);
      model.upsertPullRequests.mockResolvedValue([taken]);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(logger.warn).toHaveBeenCalledWith(
        {
          context,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          repo: taken.repository,
          number: taken.number,
          from_ticket_id: taken.ticket_id,
        },
        'Moved a pull request an ended ticket held to this one',
      );
    });

    it('should store the output of a build, stay at build for its checks and log it', async function () {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'build',
        risk: { level: 'R1' },
        runs: [run],
      });
      const pullRequest: ReportedPullRequest = {
        repository: 'Grey-Mother/forge',
        number: 87,
        url: 'https://github.com/Grey-Mother/forge/pull/87',
      };
      const output: Record<string, unknown> = {
        status: 'succeeded',
        result: { pull_requests: [pullRequest] },
      };

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        {
          status: 'succeeded',
          output,
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
      expect(model.upsertPullRequests).toHaveBeenCalledExactlyOnceWith(ticket.id, run.id, [
        pullRequest,
      ]);
      expect(model.createRun).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'in_progress', station: 'build', risk: 'R1' },
        [expect.objectContaining({ id: run.id, status: 'succeeded' })],
        expect.any(Number),
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
      expect(logger.info).toHaveBeenCalledWith(
        {
          context,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          reason: undefined,
          from: { status: 'in_progress', station: 'build' },
          to: { status: 'in_progress', station: 'build' },
          actions: [],
        },
        'Ticket moved',
      );
    });

    it('should retry a first failure as the next attempt', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running', attempt: 1 });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });

      reads(ticket);

      await report(ticket, run, { status: 'failed', error: 'oom' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'plan', 2, undefined);
    });

    it('should fail the ticket on a second plan failure in a row, and warn', async function () {
      const first: Run = buildRun({ station: 'plan', status: 'failed', attempt: 1 });
      const second: Run = buildRun({ station: 'plan', status: 'running', attempt: 2 });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        runs: [first, second],
      });

      reads(ticket);

      await report(ticket, second, { status: 'failed', error: 'model error' });

      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'failed', station: 'plan' },
        expect.any(Array),
        expect.any(Number),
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
      const run: Run = buildRun({ station: 'plan', status: 'running', attempt: 1 });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });
      const reason: string = 'x'.repeat(2_000);

      reads(ticket);

      await report(ticket, run, { status: 'failed', error: reason });

      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        {
          status: 'failed',
          output: { status: 'failed', error: reason },
          reason,
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ reason: reason.slice(0, 200) }),
        'Ticket moved',
      );
    });

    describe('When there is no gateway', function () {
      const settings = { list: vi.fn() };

      // NOTE: the stored run keeps the reason, as the real update answers it
      function readsUnpaid(ticket: PipelineTicket): void {
        reads(ticket);
        model.updateRun.mockImplementation(async (id: string, reported: RunReport) => ({
          ...ticket.runs.find((run) => run.id === id),
          status: reported.status,
          fallback_reason: reported.fallback_reason,
        }));
      }

      beforeEach(function () {
        env.LLM_BASE_URL = '';
        env.AI_CREDENTIALS_KEY = 'a1'.repeat(32);
        settings.list.mockResolvedValue([]);
        model.settings.mockReturnValue(settings);
      });

      afterEach(function () {
        env.LLM_BASE_URL = undefined;
        env.AI_CREDENTIALS_KEY = undefined;
      });

      it.each<{ station: AgentStation; status: TicketStatus }>([
        { station: 'plan', status: 'failed' },
        { station: 'build', status: 'waiting' },
        { station: 'review', status: 'waiting' },
      ])(
        'should leave the ticket $status when the plan cannot pay for a $station run',
        async function ({ station, status }) {
          const run: Run = buildRun({ station, status: 'running', attempt: 1, paid_by: 'plan' });
          const ticket: PipelineTicket = buildPipelineTicket({ station, runs: [run] });

          readsUnpaid(ticket);

          await report(ticket, run, { status: 'failed', fallback_reason: 'limit' });

          expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
            ticket.id,
            { status, station },
            expect.any(Array),
            expect.any(Number),
          );

          expect(model.createRun).not.toHaveBeenCalled();
        },
      );

      it('should retry another failure on the plan, also without a token', async function () {
        const run: Run = buildRun({
          station: 'plan',
          status: 'running',
          attempt: 1,
          paid_by: 'plan',
        });

        const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });

        readsUnpaid(ticket);

        await report(ticket, run, { status: 'failed', error: 'oom' });

        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(ticket.id, ticket.key, 'plan', 2, {
          paid_by: 'plan',
        });
      });

      it('should keep the plan as payer of a run that reports a cost', async function () {
        const run: Run = buildRun({
          station: 'plan',
          status: 'running',
          attempt: 1,
          paid_by: 'plan',
        });

        const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });

        readsUnpaid(ticket);

        await report(ticket, run, { status: 'failed', error: 'oom', usage: { cost: 7 } });

        const [[, stored]]: RunReport[][] = model.updateRun.mock.calls;

        expect(stored).not.toHaveProperty('paid_by');
        expect(stored).not.toHaveProperty('cost_usd');
      });
    });

    it('should count failures only since the last success', async function () {
      const runs: Run[] = [
        buildRun({ station: 'plan', status: 'failed', attempt: 1 }),
        buildRun({ station: 'plan', status: 'succeeded', attempt: 2 }),
        buildRun({ station: 'plan', status: 'running', attempt: 3 }),
      ];
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs });

      reads(ticket);

      await report(ticket, runs[2], { status: 'failed' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'plan', 4, undefined);
    });

    it('should retry a fix run that fails after a succeeded build, as its first failure', async function () {
      const runs: Run[] = [
        buildRun({ station: 'build', status: 'failed', attempt: 1 }),
        buildRun({ station: 'build', status: 'succeeded', attempt: 2 }),
        buildRun({ station: 'review', status: 'succeeded', attempt: 1 }),
        buildRun({ station: 'build', status: 'running', attempt: 3 }),
      ];
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'build', runs });

      reads(ticket);

      await report(ticket, runs[3], { status: 'failed' });

      expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'build', 4, undefined);
    });

    it('should open plan_approval and publish nothing when plan succeeds on R2', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R2' },
        runs: [run],
      });

      reads(ticket);

      await report(ticket, run, { status: 'succeeded' });

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'plan', risk: 'R2' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(model.createRun).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it("should follow the gates of the ticket's own copy, not of the loaded pipeline", async function () {
      const copy: Pipeline = buildPipeline({
        risks: {
          R0: { gates: [] },
          R1: { gates: ['plan_approval'] },
          R2: { gates: [] },
          R3: { gates: [] },
        },
      });

      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R1' },
        runs: [run],
        copy,
      });

      reads(ticket);

      await report(ticket, run, { status: 'succeeded' });

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'plan', risk: 'R1' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(model.createRun).not.toHaveBeenCalled();
    });

    it("should not retry a failed run when the ticket's own copy allows one attempt", async function () {
      const copy: Pipeline = buildPipeline({ defaults: { max_attempts: 1, max_rounds: 2 } });
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'build',
        risk: { level: 'R1' },
        runs: [run],
        copy,
      });

      reads(ticket);

      await report(ticket, run, { status: 'failed', error: 'tests failed' });

      expect(model.createRun).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'build', risk: 'R1' },
        expect.any(Array),
        expect.any(Number),
      );
    });

    it('should open a code_review gate when every PR is approved on R1', async function () {
      const run: Run = buildRun({ station: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R1' },
        runs: [run],
      });
      const output: Record<string, unknown> = {
        result: { reviews: [approve, { ...approve, number: 88 }] },
      };

      reads(ticket);
      model.listPullRequests.mockResolvedValue([
        buildPullRequest(),
        buildPullRequest({ number: 88 }),
      ]);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.createGate).toHaveBeenCalledWith(ticket.id, 'code_review');
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'review', risk: 'R1' },
        expect.any(Array),
        expect.any(Number),
      );
    });

    it('should open no gate, stay in progress, publish nothing and merge after the commit when R0 is approved', async function () {
      const run: Run = buildRun({ station: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R0' },
        runs: [run],
      });
      const output: Record<string, unknown> = { result: { reviews: [approve] } };

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.createGate).not.toHaveBeenCalled();
      expect(model.createRun).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'in_progress', station: 'review', risk: 'R0' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
      expect(pullRequests.merge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ticket_id: ticket.id, ticket_key: ticket.key }),
        ticket.id,
      );
      expect(model.updateState.mock.invocationCallOrder[0]).toBeLessThan(
        pullRequests.merge.mock.invocationCallOrder[0],
      );
    });

    it('should not merge an R0 run of two pull requests when the review approves only one', async function () {
      const run: Run = buildRun({ station: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R0' },
        runs: [run],
      });
      const output: Record<string, unknown> = { result: { reviews: [approve] } };

      reads(ticket);
      model.listPullRequests.mockResolvedValue([
        buildPullRequest(),
        buildPullRequest({ number: 88 }),
      ]);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(pullRequests.merge).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'waiting', station: 'review', risk: 'R0' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ repo: 'grey-mother/forge', number: 88 }),
        'The review left out a pull request of the run; a person decides',
      );
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
      expect(model.createRun).not.toHaveBeenCalled();
    });

    it('should merge the rest of an R0 ticket when the review leaves out a pull request merged already', async function () {
      const run: Run = buildRun({ station: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R0' },
        runs: [run],
      });
      const output: Record<string, unknown> = { result: { reviews: [approve] } };

      reads(ticket);
      model.listPullRequests.mockResolvedValue([
        buildPullRequest(),
        buildPullRequest({ number: 88, merged: Date.now() }),
      ]);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(pullRequests.merge).toHaveBeenCalledOnce();
    });

    it.each([
      {
        name: 'approves it, then asks for changes',
        verdicts: ['approve', 'request_changes'],
        next: { status: 'in_progress', station: 'build' },
      },
      {
        name: 'asks for changes, then approves it',
        verdicts: ['request_changes', 'approve'],
        next: { status: 'in_progress', station: 'build' },
      },
      {
        name: 'comments, then asks for changes',
        verdicts: ['comment', 'request_changes'],
        next: { status: 'in_progress', station: 'build' },
      },
      {
        name: 'approves it, then comments',
        verdicts: ['approve', 'comment'],
        next: { status: 'waiting', station: 'review' },
      },
    ])(
      'should take the worst verdict and not merge an R0 run when its review lists a pull request twice and $name',
      async function ({ verdicts, next }) {
        const run: Run = buildRun({ station: 'review', status: 'running' });
        const ticket: PipelineTicket = buildPipelineTicket({
          station: 'review',
          risk: { level: 'R0' },
          runs: [run],
        });

        const reviews: Record<string, unknown>[] = verdicts.map((verdict) => ({
          ...approve,
          verdict,
        }));

        const output: Record<string, unknown> = { result: { reviews } };

        reads(ticket);
        model.listPullRequests.mockResolvedValue([buildPullRequest()]);

        await report(ticket, run, { ...output, status: 'succeeded' });

        expect(pullRequests.merge).not.toHaveBeenCalled();
        expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          { ...next, risk: 'R0' },
          expect.any(Array),
          expect.any(Number),
        );
      },
    );

    describe('and the review asks for changes', function () {
      const refusal: RunReportBody = {
        status: 'succeeded',
        result: { reviews: [{ ...approve, verdict: 'request_changes' }] },
      };

      // NOTE: a ticket whose review runs, after as many fix builds that a review started
      function reviewedAfter(rounds: number): { ticket: PipelineTicket; run: Run } {
        const run: Run = buildRun({ station: 'review', status: 'running', created: 10_000 });
        const before: Run[] = Array.from({ length: rounds }, (_, round) => [
          buildRun({ station: 'review', status: 'succeeded', created: 1_000 * round + 1 }),
          buildRun({ station: 'build', status: 'succeeded', created: 1_000 * round + 2 }),
        ]).flat();

        const first: Run = buildRun({ station: 'build', status: 'succeeded', created: 0 });
        const ticket: PipelineTicket = buildPipelineTicket({
          station: 'review',
          risk: { level: 'R0' },
          runs: [first, ...before, run],
        });

        reads(ticket);
        model.listPullRequests.mockResolvedValue([buildPullRequest()]);

        return { ticket, run };
      }

      function startsBuild(ticket: PipelineTicket): void {
        expect(model.createRun).toHaveBeenCalledOnce();
        expect(model.createRun.mock.calls[0]).toEqual(expect.arrayContaining([ticket.id, 'build']));
        expect(model.createGate).not.toHaveBeenCalled();
        expect(publishStationRequested).toHaveBeenCalledOnce();
        expect(pullRequests.merge).not.toHaveBeenCalled();
      }

      function opensGate(ticket: PipelineTicket): void {
        expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
        expect(model.createRun).not.toHaveBeenCalled();
        expect(publishStationRequested).not.toHaveBeenCalled();
        expect(pullRequests.merge).not.toHaveBeenCalled();
      }

      afterEach(function () {
        env.REVIEW_MAX_ROUNDS = 2;
      });

      it.each([{ rounds: 0 }, { rounds: 1 }])(
        'should start a build after $rounds rounds of 2',
        async function ({ rounds }) {
          const { ticket, run } = reviewedAfter(rounds);

          await report(ticket, run, refusal);

          startsBuild(ticket);
        },
      );

      it('should open the gate after 2 rounds of 2', async function () {
        const { ticket, run } = reviewedAfter(2);

        await report(ticket, run, refusal);

        opensGate(ticket);
      });

      it('should start a build after 2 rounds once a person asked for changes', async function () {
        const { ticket, run } = reviewedAfter(2);
        const asked: Gate = buildGate({
          kind: 'code_review',
          status: 'changes_requested',
          decided_by: userId,
          decided: new Date(5_000).toISOString(),
        });

        model.listGates.mockResolvedValue([asked]);

        await report(ticket, run, refusal);

        startsBuild(ticket);
        expect(model.listGates).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
      });

      it('should open the gate at once when the rounds are turned off', async function () {
        const { ticket, run } = reviewedAfter(0);

        env.REVIEW_MAX_ROUNDS = 0;

        await report(ticket, run, refusal);

        opensGate(ticket);
      });

      it('should start one build when the same report is sent twice', async function () {
        const { ticket, run } = reviewedAfter(0);

        await report(ticket, run, refusal);

        reads({ ...ticket, station: 'build', runs: [{ ...run, status: 'succeeded' }] });

        await report(ticket, run, refusal);

        startsBuild(ticket);
      });
    });

    it.each([
      { name: 'no result', output: {} },
      { name: 'no reviews', output: { result: {} } },
      { name: 'an empty reviews list', output: { result: { reviews: [] } } },
    ])(
      'should record a succeeded review with $name as failed and retry it',
      async function ({ output }) {
        const run: Run = buildRun({ station: 'review', status: 'running' });
        const ticket: PipelineTicket = buildPipelineTicket({ station: 'review', runs: [run] });

        reads(ticket);

        const reported: Recorded = await report(ticket, run, { ...output, status: 'succeeded' });

        expect(reported.changed).toBe(true);
        expect(model.updateRun).toHaveBeenCalledWith(
          run.id,
          {
            status: 'failed',
            output: { ...output, status: 'succeeded' },
            reason: 'invalid review output',
            finished: expect.any(Number),
          },
          expect.any(Number),
        );
        expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'review', 2, undefined);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ ticket_id: ticket.id, run_id: run.id }),
          expect.any(String),
        );
      },
    );

    it.each([
      { name: 'no result', pulls: undefined, problem: 'no pull requests' },
      { name: 'an empty pull_requests list', pulls: [], problem: 'no pull requests' },
      {
        name: "a pull request outside the ticket's repositories",
        pulls: [{ ...reportedPull, repository: 'Grey-Mother/billing' }],
        problem: "a pull request outside the ticket's repositories",
      },
      {
        name: 'a pull request listed twice, in other letters',
        pulls: [reportedPull, { ...reportedPull, repository: 'grey-mother/FORGE' }],
        problem: 'a pull request listed twice',
      },
    ])(
      'should record a succeeded build run with $name as failed and retry it',
      async function ({ pulls, problem }) {
        const run: Run = buildRun({ station: 'build', status: 'running' });
        const ticket: PipelineTicket = buildPipelineTicket({ station: 'build', runs: [run] });
        const output: Record<string, unknown> = { result: { pull_requests: pulls } };

        reads(ticket);

        const reported: Recorded = await report(ticket, run, { ...output, status: 'succeeded' });

        expect(reported.changed).toBe(true);
        expect(model.updateRun).toHaveBeenCalledWith(
          run.id,
          {
            status: 'failed',
            output: { ...output, status: 'succeeded' },
            reason: 'invalid code output',
            finished: expect.any(Number),
          },
          expect.any(Number),
        );
        expect(model.upsertPullRequests).not.toHaveBeenCalled();
        expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'build', 2, undefined);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ ticket_id: ticket.id, run_id: run.id, problem }),
          'A succeeded build run reported pull requests it cannot take',
        );
      },
    );

    it('should not take a build pull request of another organization, though a ticket saved before it had one lists its repository', async function () {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'build',
        runs: [run],
        repositories: ['Grey-Mother/forge', 'second-org/web'],
      });
      const outside: ReportedPullRequest = { ...reportedPull, repository: 'second-org/web' };

      reads(ticket);

      await report(ticket, run, {
        status: 'succeeded',
        result: { pull_requests: [reportedPull, outside] },
      });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        expect.objectContaining({ status: 'failed', reason: 'invalid code output' }),
        expect.any(Number),
      );
      expect(model.upsertPullRequests).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ problem: "a pull request outside the ticket's repositories" }),
        'A succeeded build run reported pull requests it cannot take',
      );
    });

    it("should close, after a cancel, only the late pull requests of the ticket's own organization", async function () {
      const run: Run = buildRun({ station: 'build', status: 'failed' });
      const ticket: PipelineTicket = buildPipelineTicket({
        status: 'cancelled',
        station: 'build',
        runs: [run],
        repositories: ['Grey-Mother/forge', 'second-org/web'],
      });
      const outside: ReportedPullRequest = { ...reportedPull, repository: 'second-org/web' };
      const closed = vi.fn<(log: object, pull: ReportedPullRequest) => Promise<void>>();

      reads(ticket);
      model.getRunOutcome.mockResolvedValue({ output: null, reason: 'cancelled' });
      orchestrator['closeOwned'] = closed;

      await report(ticket, run, {
        status: 'succeeded',
        result: { pull_requests: [reportedPull, outside] },
      });

      expect(closed.mock.calls.map(([, pull]) => pull)).toEqual([reportedPull]);
    });

    it('should record a build run as failed when another live ticket holds its pull request', async function () {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'build', runs: [run] });
      const output: Record<string, unknown> = { result: { pull_requests: [reportedPull] } };

      reads(ticket);
      model.listHeldByLiveTickets.mockResolvedValue([buildPullRequest()]);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.listHeldByLiveTickets).toHaveBeenCalledExactlyOnceWith(ticket.id, [
        reportedPull,
      ]);
      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        {
          status: 'failed',
          output: { ...output, status: 'succeeded' },
          reason: 'invalid code output',
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
      expect(model.upsertPullRequests).not.toHaveBeenCalled();
    });

    it('should refuse and log a report the ticket state cannot take', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        status: 'waiting',
        station: 'plan',
        runs: [run],
      });

      reads(ticket);

      await expect(report(ticket, run, { status: 'succeeded' })).rejects.toBeInstanceOf(
        ConflictError,
      );

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ context, ticket_id: ticket.id, ticket_key: ticket.key }),
        'Refused an input that does not fit',
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
    });
  });

  describe('When a run reports usage, a job name and its times', function () {
    const NOW: number = 10_000_000;
    const usage: Record<string, unknown> = {
      model: 'claude-opus-5-5',
      steps: 12,
      input_tokens: 120_000,
      output_tokens: 4_000,
      reasoning_tokens: 0,
      cache_read_tokens: 10,
      cache_write_tokens: 20,
      cost: 1.25,
    };

    let run: Run;
    let ticket: PipelineTicket;

    // NOTE: only Date is faked, so forge's clock reads NOW and the sweep timer stays real
    beforeEach(function () {
      vi.useFakeTimers({ now: NOW, toFake: ['Date'] });

      run = buildRun({ status: 'running' });
      // NOTE: a done ticket records the run without moving, so only the report is checked
      ticket = buildPipelineTicket({ status: 'done', runs: [run] });

      reads(ticket);
    });

    afterEach(function () {
      vi.useRealTimers();
    });

    it('should store the usage of a report that ends the run, its finish time and its cost', async function () {
      const body: RunReportBody = { status: 'succeeded', usage };
      model.updateRun.mockResolvedValue({ ...run, status: 'succeeded', cost_usd: 1.25 });

      const reported: Recorded = await report(ticket, run, body);

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        {
          status: 'succeeded',
          output: body,
          model: 'claude-opus-5-5',
          input_tokens: 120_000,
          output_tokens: 4_000,
          reasoning_tokens: 0,
          cache_read_tokens: 10,
          cache_write_tokens: 20,
          cost_usd: 1.25,
          finished: NOW,
        },
        NOW,
      );
      expect(reported.run.cost_usd).toBe(1.25);
    });

    it('should store the usage of a failed report too', async function () {
      const body: RunReportBody = { status: 'failed', error: 'boom', usage: { cost: 0.5 } };

      await report(ticket, run, body);

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        {
          status: 'failed',
          output: body,
          reason: 'boom',
          cost_usd: 0.5,
          finished: NOW,
        },
        NOW,
      );
    });

    it('should drop U+0000 from the model and the job name', async function () {
      const body: RunReportBody = {
        status: 'succeeded',
        job_name: 'agent\u0000-1',
        usage: { model: 'opus\u0000' },
      };

      await report(ticket, run, body);

      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        expect.objectContaining({ model: 'opus', job_name: 'agent-1' }),
        expect.any(Number),
      );
    });

    it('should store no job name when it is only U+0000', async function () {
      await report(ticket, run, { status: 'succeeded', job_name: '\u0000\u0000' });

      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        expect.not.objectContaining({ job_name: expect.anything() }),
        expect.any(Number),
      );
    });

    it('should store no model when it is only U+0000', async function () {
      await report(ticket, run, { status: 'succeeded', usage: { model: '\u0000', cost: 1 } });

      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        expect.not.objectContaining({ model: expect.anything() }),
        expect.any(Number),
      );
    });

    it.each([
      {
        name: 'a negative cost',
        sent: { cost: -1, input_tokens: 5 },
        stored: { input_tokens: 5 },
        skipped: ['cost'],
      },
      {
        name: 'a cost too large for its column',
        sent: { cost: 1e9, input_tokens: 5 },
        stored: { input_tokens: 5 },
        skipped: ['cost'],
      },
      {
        name: 'a cost that is not a number',
        sent: { cost: '1.25', input_tokens: 5 },
        stored: { input_tokens: 5 },
        skipped: ['cost'],
      },
      {
        name: 'a token count that is not an integer',
        sent: { input_tokens: 1.5, cost: 1 },
        stored: { cost_usd: 1 },
        skipped: ['input_tokens'],
      },
      {
        name: 'a negative token count',
        sent: { output_tokens: -1, cost: 1 },
        stored: { cost_usd: 1 },
        skipped: ['output_tokens'],
      },
      {
        name: 'a model over 200 characters',
        sent: { model: 'm'.repeat(201), cost: 1 },
        stored: { cost_usd: 1 },
        skipped: ['model'],
      },
    ])(
      'should skip $name with a warning and store the other fields',
      async function ({ sent, stored, skipped }) {
        const body: RunReportBody = { status: 'succeeded', usage: sent };

        await report(ticket, run, body);

        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
          run.id,
          { status: 'succeeded', output: body, finished: NOW, ...stored },
          NOW,
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ run_id: run.id, skipped }),
          'Skipped usage fields that do not fit',
        );
      },
    );

    it('should skip a usage that is not an object, and still end the run', async function () {
      const body: RunReportBody = { status: 'succeeded', usage: 'lots' };

      await report(ticket, run, body);

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        { status: 'succeeded', output: body, finished: NOW },
        NOW,
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ run_id: run.id, skipped: ['usage'] }),
        'Skipped usage fields that do not fit',
      );
    });

    it('should not warn for a usage whose fields all fit', async function () {
      await report(ticket, run, { status: 'succeeded', usage });

      expect(logger.warn).not.toHaveBeenCalledWith(
        expect.anything(),
        'Skipped usage fields that do not fit',
      );
    });

    it('should answer the run with its stored job name', async function () {
      model.updateRun.mockResolvedValue({ ...run, status: 'succeeded', job_name: 'agent-1' });

      const reported: Recorded = await report(ticket, run, { status: 'succeeded' });

      expect(reported.run.job_name).toBe('agent-1');
    });

    it('should refuse usage on a running report with 400 and record nothing', async function () {
      const requested: Run = buildRun({ status: 'requested' });
      const open: PipelineTicket = buildPipelineTicket({ runs: [requested] });

      reads(open);

      await expect(report(open, requested, { status: 'running', usage })).rejects.toEqual(
        new BadRequestError('A running report cannot have usage'),
      );
      expect(model.transaction).not.toHaveBeenCalled();
      expect(model.updateRun).not.toHaveBeenCalled();
    });

    it('should set started, not finished, on the running report, with its job name', async function () {
      const requested: Run = buildRun({ status: 'requested' });
      const open: PipelineTicket = buildPipelineTicket({ runs: [requested] });

      reads(open);

      await report(open, requested, { status: 'running', job_name: 'agent-5d0f7a3c' });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        requested.id,
        {
          status: 'running',
          job_name: 'agent-5d0f7a3c',
          started: NOW,
        },
        NOW,
      );
    });

    it('should only fill the job name and usage the run has none of, for a repeated report', async function () {
      const ended: Run = buildRun({ status: 'succeeded', cost_usd: 1.25 });
      const done: PipelineTicket = buildPipelineTicket({ status: 'done', runs: [ended] });

      reads(done);

      model.fillRun.mockResolvedValue(ended);

      const reported: Recorded = await report(done, ended, { status: 'succeeded', usage });

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(model.fillRun).toHaveBeenCalledExactlyOnceWith(ended.id, {
        model: 'claude-opus-5-5',
        input_tokens: 120_000,
        output_tokens: 4_000,
        reasoning_tokens: 0,
        cache_read_tokens: 10,
        cache_write_tokens: 20,
        cost_usd: 1.25,
      });
      expect(reported).toEqual({
        run: {
          id: ended.id,
          ticket_id: done.id,
          station: ended.station,
          attempt: ended.attempt,
          status: 'succeeded',
          cost_usd: 1.25,
          created: new Date(ended.created).toISOString(),
          modified: new Date(ended.modified).toISOString(),
        },
        changed: false,
      });
    });

    it('should keep the usage of a report that came after the run timed out, and answer its cost', async function () {
      const timedOut: Run = buildRun({ status: 'failed' });
      const done: PipelineTicket = buildPipelineTicket({ status: 'done', runs: [timedOut] });

      reads(done);
      model.getRunOutcome.mockResolvedValue({ output: null, reason: 'timeout' });
      model.fillRun.mockResolvedValue({ ...timedOut, cost_usd: 1.25 });

      const reported: Recorded = await report(done, timedOut, { status: 'succeeded', usage });

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(model.fillRun).toHaveBeenCalledExactlyOnceWith(
        timedOut.id,
        expect.objectContaining({ cost_usd: 1.25, input_tokens: 120_000 }),
      );
      expect(reported).toEqual({
        run: {
          id: timedOut.id,
          ticket_id: done.id,
          station: timedOut.station,
          attempt: timedOut.attempt,
          status: 'failed',
          error: 'timeout',
          cost_usd: 1.25,
          created: new Date(timedOut.created).toISOString(),
          modified: new Date(timedOut.modified).toISOString(),
        },
        changed: false,
      });
    });

    it('should keep the job_name of a repeated running report', async function () {
      model.fillRun.mockResolvedValue({ ...run, job_name: 'agent-5d0f7a3c' });

      const reported: Recorded = await report(ticket, run, {
        status: 'running',
        job_name: 'agent-5d0f7a3c',
      });

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(model.fillRun).toHaveBeenCalledExactlyOnceWith(run.id, { job_name: 'agent-5d0f7a3c' });
      expect(reported.run).toEqual(expect.objectContaining({ job_name: 'agent-5d0f7a3c' }));
      expect(reported.changed).toBe(false);
    });

    it('should fill nothing for an ignored report without a job_name or usage', async function () {
      await report(ticket, run, { status: 'running' });

      expect(model.fillRun).not.toHaveBeenCalled();
    });

    it('should leave cost_usd out of the run when it has none, and keep a cost of 0', async function () {
      model.updateRun.mockResolvedValueOnce({ ...run, status: 'succeeded' });

      const without: Recorded = await report(ticket, run, { status: 'succeeded' });

      model.updateRun.mockResolvedValueOnce({ ...run, status: 'succeeded', cost_usd: 0 });

      const free: Recorded = await report(ticket, run, { status: 'succeeded' });

      expect(without.run).not.toHaveProperty('cost_usd');
      expect(free.run.cost_usd).toBe(0);
    });
  });

  describe('When a run reports a risk', function () {
    const pullRequests: ReportedPullRequest[] = [
      {
        repository: 'Grey-Mother/forge',
        number: 87,
        url: 'https://github.com/Grey-Mother/forge/pull/87',
      },
    ];

    // NOTE: a succeeded run's output, with the risk the agent reports in its result
    function outputWith(result: Record<string, unknown>, risk?: unknown): Record<string, unknown> {
      const reported: Record<string, unknown> = isMissing(risk) ? result : { ...result, risk };
      const output: Record<string, unknown> = { status: 'succeeded', result: reported };

      return output;
    }

    function isMissing(value: unknown): boolean {
      const missing: boolean = value === undefined;

      return missing;
    }

    it('should raise an R1 ticket whose plan reports R2, and open plan_approval', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R1', reason: 'Copy change only' },
        runs: [run],
      });
      const output: Record<string, unknown> = outputWith(
        {},
        { level: 'R2', reason: 'It touches auth' },
      );

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRisk).toHaveBeenCalledExactlyOnceWith(ticket.id, {
        level: 'R2',
        reason: 'raised by the plan agent: It touches auth',
      });
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'plan', risk: 'R2' },
        expect.any(Array),
        expect.any(Number),
      );
    });

    it('should open code_review instead of merging when an R0 review reports R1', async function () {
      const run: Run = buildRun({ station: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R0' },
        runs: [run],
      });
      const output: Record<string, unknown> = outputWith(
        { reviews: [approve] },
        { level: 'R1', reason: 'The migration locks a table' },
      );

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRisk).toHaveBeenCalledExactlyOnceWith(ticket.id, {
        level: 'R1',
        reason: 'raised by the review agent: The migration locks a table',
      });
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'review', risk: 'R1' },
        expect.any(Array),
        expect.any(Number),
      );
    });

    it('should raise an R0 ticket whose build reports R2, then open code_review after its review', async function () {
      const codeRun: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'build',
        risk: { level: 'R0' },
        runs: [codeRun],
      });
      const output: Record<string, unknown> = outputWith(
        { pull_requests: pullRequests },
        { level: 'R2', reason: 'It changes billing' },
      );
      const raised: Risk = { level: 'R2', reason: 'raised by the code agent: It changes billing' };

      reads(ticket);

      await report(ticket, codeRun, { ...output, status: 'succeeded' });

      expect(model.updateRisk).toHaveBeenCalledExactlyOnceWith(ticket.id, raised);

      const reviewRun: Run = buildRun({ station: 'review', status: 'running' });
      const atReview: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: raised,
        runs: [{ ...codeRun, status: 'succeeded' }, reviewRun],
      });

      reads(atReview);

      await report(atReview, reviewRun, {
        ...outputWith({ reviews: [approve] }),
        status: 'succeeded',
      });

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(atReview.id, 'code_review');
    });

    it('should raise an R0 ticket to R1 when its plan changes a repository it was not sent with', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R0' },
        repositories: ['Grey-Mother/forge'],
        runs: [run],
      });
      const repositories: string[] = ['Grey-Mother/forge', 'Grey-Mother/agent'];

      reads(ticket);

      await report(ticket, run, { ...outputWith({ repositories }), status: 'succeeded' });

      expect(model.updateRisk).toHaveBeenCalledExactlyOnceWith(ticket.id, {
        level: 'R1',
        reason:
          'raised by forge: the plan changes Grey-Mother/agent, which the ticket was not sent with',
      });
      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'build',
        1,
        undefined,
      );
    });

    it.each([
      {
        name: 'an R0 plan that stays in its repositories, whatever their case',
        risk: { level: 'R0' },
        repositories: ['grey-mother/forge'],
      },
      { name: 'an R0 ticket sent without repositories', risk: { level: 'R0' }, repositories: [] },
      {
        name: 'an R1 plan that adds a repository',
        risk: { level: 'R1' },
        repositories: ['Grey-Mother/agent'],
      },
    ] as const)('should not raise $name', async function ({ risk, repositories }) {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk,
        repositories: [...repositories],
        runs: [run],
      });
      const planned: string[] = ['Grey-Mother/forge'];

      reads(ticket);

      await report(ticket, run, { ...outputWith({ repositories: planned }), status: 'succeeded' });

      expect(model.updateRisk).not.toHaveBeenCalled();
    });

    it('should raise to the lowest level with code_review in the copy when R1 has none', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const pipeline: Pipeline = buildPipeline();
      const copy: Pipeline = buildPipeline({
        risks: { ...pipeline.risks, R1: { gates: [] }, R2: { gates: ['code_review'] } },
      });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R0' },
        repositories: ['Grey-Mother/forge'],
        runs: [run],
        copy,
      });
      const repositories: string[] = ['Grey-Mother/agent'];

      reads(ticket);

      await report(ticket, run, { ...outputWith({ repositories }), status: 'succeeded' });

      expect(model.updateRisk).toHaveBeenCalledExactlyOnceWith(ticket.id, {
        level: 'R2',
        reason:
          'raised by forge: the plan changes Grey-Mother/agent, which the ticket was not sent with',
      });
    });

    it('should keep the agent risk when it is higher than an added repository', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R0' },
        repositories: ['Grey-Mother/forge'],
        runs: [run],
      });
      const repositories: string[] = ['Grey-Mother/agent'];
      const output: Record<string, unknown> = outputWith(
        { repositories },
        { level: 'R2', reason: 'It touches auth' },
      );

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRisk).toHaveBeenCalledExactlyOnceWith(ticket.id, {
        level: 'R2',
        reason: 'raised by the plan agent: It touches auth',
      });
    });

    it.each([
      { name: 'a lower level', risk: { level: 'R1', reason: 'Small' } },
      { name: 'the same level', risk: { level: 'R2', reason: 'Same' } },
      { name: 'no risk', risk: undefined },
    ])('should change nothing for $name, and the run still succeeds', async function ({ risk }) {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R2' },
        runs: [run],
      });
      const output: Record<string, unknown> = outputWith({}, risk);

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        {
          status: 'succeeded',
          output,
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
      expect(model.updateRisk).not.toHaveBeenCalled();
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
    });

    it('should leave an unset risk unset', async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });
      const output: Record<string, unknown> = outputWith({}, { level: 'R3', reason: 'Big' });

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRisk).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'plan' },
        expect.any(Array),
        expect.any(Number),
      );
    });

    it.each([
      { name: 'failed', status: 'failed', output: outputWith({}, { level: 'R3', reason: 'Big' }) },
      {
        name: 'incomplete',
        status: 'incomplete',
        output: outputWith({}, { level: 'R3', reason: 'Big' }),
      },
      {
        name: 'succeeded build run without pull requests, recorded as failed,',
        status: 'succeeded',
        output: outputWith({}, { level: 'R3', reason: 'Big' }),
      },
    ] as const)("should ignore a $name run's risk", async function ({ status, output }) {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'build',
        risk: { level: 'R1' },
        runs: [run],
      });

      reads(ticket);

      await report(ticket, run, { ...output, status });

      expect(model.updateRisk).not.toHaveBeenCalled();
      expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'build', 2, undefined);
    });
  });

  describe('When a plan run reports parts', function () {
    const repositories: string[] = ['Grey-Mother/forge'];

    let run: Run;
    let ticket: PipelineTicket;

    beforeEach(function () {
      run = buildRun({ station: 'plan', status: 'running' });
      ticket = buildPipelineTicket({ station: 'plan', runs: [run] });

      reads(ticket);
    });

    it.each<{ name: string; result: Record<string, unknown> }>([
      { name: 'valid parts', result: { repositories, parts: buildReportedParts(2) } },
      { name: 'no parts', result: { repositories } },
    ])('should open the plan gate for a plan with $name', async function ({ result }) {
      await report(ticket, run, { status: 'succeeded', result });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        expect.objectContaining({ status: 'succeeded' }),
        expect.any(Number),
      );
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it.each<{ name: string; parts: unknown; gates: number; builds: number }>([
      { name: 'a plan with parts', parts: buildReportedParts(2), gates: 1, builds: 0 },
      { name: 'a plan without parts', parts: null, gates: 0, builds: 1 },
      {
        name: 'a stored plan whose parts do not fit',
        parts: [{ title: 'Add the new checkout' }],
        gates: 0,
        builds: 1,
      },
    ])(
      'should open $gates plan gates and request $builds builds on R0 for $name',
      async function ({ parts, gates, builds }) {
        const low: PipelineTicket = { ...ticket, risk: { level: 'R0' } };

        reads(low);
        model.listProposedRows.mockResolvedValue([{ ticket_id: low.id, parts }]);

        await report(low, run, { status: 'succeeded', result: { repositories } });

        expect(model.listProposedRows).toHaveBeenCalledWith([low.id]);
        expect(model.createGate).toHaveBeenCalledTimes(gates);
        expect(model.createRun).toHaveBeenCalledTimes(builds);
      },
    );

    it("should fail a run whose parts break a rule, log the rule, try again and keep the ticket's repositories", async function () {
      const title: string = 'x'.repeat(301);
      const parts: Record<string, unknown>[] = [buildReportedPart(), buildReportedPart({ title })];

      await report(ticket, run, { status: 'succeeded', result: { repositories, parts } });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        expect.objectContaining({ status: 'failed', reason: 'invalid plan output' }),
        expect.any(Number),
      );
      expect(model.updateRepositories).not.toHaveBeenCalled();
      expect(model.createGate).not.toHaveBeenCalled();
      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'plan',
        2,
        undefined,
      );
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          ticket_key: ticket.key,
          run_id: run.id,
          rule: 'shape',
          part: 2,
          detail: expect.stringMatching(/^title: /),
        }),
        'A succeeded plan run reported parts it cannot take',
      );
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(title);
    });

    it('should fail a run that reports parts and no repositories', async function () {
      const result: Record<string, unknown> = { parts: buildReportedParts(2) };

      await report(ticket, run, { status: 'succeeded', result });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        expect.objectContaining({ status: 'failed', reason: 'invalid plan output' }),
        expect.any(Number),
      );

      expect(model.createGate).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ rule: 'repository_outside_plan', part: 1 }),
        'A succeeded plan run reported parts it cannot take',
      );
    });

    it('should tell of a repository of another organization first', async function () {
      const result: Record<string, unknown> = { repositories: ['acme/billing'], parts: [] };

      await report(ticket, run, { status: 'succeeded', result });

      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ outside: ['acme/billing'] }),
        "A succeeded plan run named repositories outside the ticket's organization",
      );
    });

    it('should not read the parts of a plan run that failed', async function () {
      await report(ticket, run, { status: 'failed', error: 'Out of time', result: { parts: [] } });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        expect.objectContaining({ status: 'failed', reason: 'Out of time' }),
        expect.any(Number),
      );
    });
  });

  describe('When a run reports repositories', function () {
    const repositories: string[] = ['Grey-Mother/forge', 'Grey-Mother/billing'];

    it("should replace the ticket's repositories with those a succeeded plan run reports", async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });
      const output: Record<string, unknown> = { result: { repositories } };

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRepositories).toHaveBeenCalledExactlyOnceWith(ticket.id, repositories);
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'plan_approval');
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it("should fail a succeeded plan run that names a repository of another organization than the ticket's, and keep the ticket's own", async function () {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'plan', runs: [run] });
      const outside: string[] = ['Grey-Mother/forge', 'acme/billing'];

      reads(ticket);

      await report(ticket, run, { result: { repositories: outside }, status: 'succeeded' });

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        run.id,
        expect.objectContaining({ status: 'failed', reason: 'invalid plan output' }),
        expect.any(Number),
      );
      expect(model.updateRepositories).not.toHaveBeenCalled();
      expect(model.createGate).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ organization: 'grey-mother', outside: ['acme/billing'] }),
        "A succeeded plan run named repositories outside the ticket's organization",
      );
    });

    it.each([
      { station: 'build', result: { repositories, pull_requests: [reportedPull] } },
      { station: 'review', result: { repositories, reviews: [approve] } },
    ] as const)(
      'should ignore the repositories a succeeded $station run reports',
      async function ({ station, result }) {
        const run: Run = buildRun({ station, status: 'running' });
        const ticket: PipelineTicket = buildPipelineTicket({ station, runs: [run] });

        reads(ticket);
        model.listPullRequests.mockResolvedValue([buildPullRequest()]);

        await report(ticket, run, { status: 'succeeded', result });

        expect(model.updateRepositories).not.toHaveBeenCalled();
        expect(model.updateRun).toHaveBeenCalledWith(
          run.id,
          expect.objectContaining({ status: 'succeeded' }),
          expect.any(Number),
        );
      },
    );

    it("should refuse a build pull request outside the ticket's repositories, though the report names its repository", async function () {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'build', runs: [run] });
      const pull: ReportedPullRequest = { ...reportedPull, repository: 'Grey-Mother/billing' };
      const output: Record<string, unknown> = {
        result: { repositories, pull_requests: [pull] },
      };

      reads(ticket);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateRun).toHaveBeenCalledWith(
        run.id,
        {
          status: 'failed',
          output: { ...output, status: 'succeeded' },
          reason: 'invalid code output',
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
      expect(model.upsertPullRequests).not.toHaveBeenCalled();
      expect(model.updateRepositories).not.toHaveBeenCalled();
      expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'build', 2, undefined);
    });

    it.each([
      { name: 'failed', status: 'failed', result: { repositories } },
      { name: 'incomplete', status: 'incomplete', result: { repositories } },
      {
        name: 'succeeded build run without pull requests, recorded as failed,',
        status: 'succeeded',
        result: { repositories },
      },
    ] as const)("should ignore a $name run's repositories", async function ({ status, result }) {
      const run: Run = buildRun({ station: 'build', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({ station: 'build', runs: [run] });

      reads(ticket);

      await report(ticket, run, { status, result });

      expect(model.updateRepositories).not.toHaveBeenCalled();
      expect(model.createRun).toHaveBeenCalledWith(ticket.id, ticket.key, 'build', 2, undefined);
    });
  });

  describe('When a person decides a gate', function () {
    // NOTE: a ticket waiting at its open gate as the model reads it under the lock; a budget gate's at build by default
    function waitingAt(
      kind: Gate['kind'],
      station: Run['station'] = GATE_STATIONS[kind] ?? 'build',
    ): { gate: Gate; ticket: PipelineTicket } {
      const ticket: PipelineTicket = buildPipelineTicket({
        status: 'waiting',
        station,
        risk: { level: 'R2' },
        runs: [buildRun({ station, status: 'succeeded' })],
      });
      const gate: Gate = buildGate({ ticket_id: ticket.id, kind });
      const locked: PipelineTicket = {
        ...ticket,
        gate: { id: gate.id, kind, created: gate.created },
      };

      model.getByIdForUpdate.mockResolvedValue(locked);
      model.decideGate.mockImplementation(async (_id: string, { status, comment }) => ({
        ...gate,
        status,
        ...(comment && { comment }),
        decided_by: userId,
      }));

      return { gate, ticket: locked };
    }

    it('should close an approved plan_approval, request build and publish it after the commit', async function () {
      const { gate, ticket } = waitingAt('plan_approval');
      const input: DecideGateInput = { status: 'approved', comment: 'Looks right' };
      const decided: Gate = await orchestrator.decideGate(decisionFor(gate), input);

      expect(decided).toEqual({
        ...gate,
        status: 'approved',
        comment: 'Looks right',
        decided_by: userId,
      });
      expect(model.getByIdForUpdate).toHaveBeenCalledWith(ticket.id, false);
      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(gate.id, input, userId);
      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'build',
        1,
        undefined,
      );
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'in_progress', station: 'build', risk: 'R2' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(
        context,
        expect.objectContaining({ ticket_id: ticket.id, station: 'build' }),
      );
    });

    it('should cancel the ticket on a rejected code_review, then close its pull requests', async function () {
      const { gate, ticket } = waitingAt('code_review');

      await orchestrator.decideGate(decisionFor(gate), { status: 'rejected' });

      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'cancelled', station: 'review', risk: 'R2' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(pullRequests.close).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ticket_id: ticket.id }),
        ticket.id,
      );
      expect(model.updateState.mock.invocationCallOrder[0]).toBeLessThan(
        pullRequests.close.mock.invocationCallOrder[0],
      );
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it('should keep the ticket cancelled and log it when closing its pull requests fails', async function () {
      const { gate, ticket } = waitingAt('code_review');
      const err: Error = new Error('connection lost');

      pullRequests.close.mockRejectedValue(err);

      await expect(
        orchestrator.decideGate(decisionFor(gate), { status: 'rejected' }),
      ).resolves.toMatchObject({ status: 'rejected' });

      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'cancelled', station: 'review', risk: 'R2' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ ticket_id: ticket.id, err }),
        'Failed to close the pull requests',
      );
    });

    it('should merge after an approved code_review and finish the ticket at deploy', async function () {
      const { gate, ticket } = waitingAt('code_review');
      const reviewed: Run[] = ticket.runs;

      model.getByIdForUpdate.mockResolvedValueOnce(ticket).mockResolvedValueOnce({
        ...ticket,
        status: 'in_progress',
        gate: undefined,
        runs: reviewed,
      });

      await orchestrator.decideGate(decisionFor(gate), { status: 'approved' });

      expect(pullRequests.merge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ticket_id: ticket.id }),
        ticket.id,
      );
      expect(model.updateState.mock.calls.map(([, state]) => state)).toEqual([
        { status: 'in_progress', station: 'review', risk: 'R2' },
        { status: 'done', station: 'deploy', risk: 'R2' },
      ]);
    });

    it('should send the plan comments with changes requested, in the transaction that requests the replan', async function () {
      const { gate, ticket } = waitingAt('plan_approval');

      await orchestrator.decideGate(decisionFor(gate), { status: 'changes_requested' });

      expect(model.transaction).toHaveBeenCalledOnce();
      expect(model.sendPlanComments).toHaveBeenCalledExactlyOnceWith(ticket.id, gate.id);
      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'plan',
        2,
        undefined,
      );
    });

    it('should not decide when the plan comments cannot be sent', async function () {
      const { gate } = waitingAt('plan_approval');
      const err: Error = new Error('Connection lost');

      model.sendPlanComments.mockRejectedValueOnce(err);

      await expect(
        orchestrator.decideGate(decisionFor(gate), { status: 'changes_requested' }),
      ).rejects.toBe(err);

      expect(model.createRun).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it.each([
      { kind: 'plan_approval', status: 'approved' },
      { kind: 'plan_approval', status: 'rejected' },
      { kind: 'code_review', status: 'changes_requested' },
      { kind: 'budget', status: 'approved' },
    ] as const)(
      'should leave the plan comments unsent on $status at $kind',
      async function ({ kind, status }) {
        const { gate } = waitingAt(kind);

        await orchestrator.decideGate(decisionFor(gate), { status });

        expect(model.decideGate).toHaveBeenCalledOnce();
        expect(model.sendPlanComments).not.toHaveBeenCalled();
      },
    );

    it('should answer not found when the ticket was deleted since the gate was read', async function () {
      const { gate } = waitingAt('plan_approval');

      model.getByIdForUpdate.mockResolvedValue(undefined);

      await expect(
        orchestrator.decideGate(decisionFor(gate), { status: 'approved' }),
      ).rejects.toEqual(new NotFoundError(`Gate '${gate.id}' does not exist`));
      expect(model.decideGate).not.toHaveBeenCalled();
    });

    it('should answer conflict for a gate that is no longer the open one, and change nothing', async function () {
      const { gate, ticket } = waitingAt('plan_approval');

      model.getByIdForUpdate.mockResolvedValue({ ...ticket, gate: undefined });

      await expect(
        orchestrator.decideGate(decisionFor(gate), { status: 'approved' }),
      ).rejects.toEqual(new ConflictError(`Gate '${gate.id}' was already decided`));
      expect(model.decideGate).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    describe('When its plan may have parts', function () {
      const boundary = (number: number, key: string): string =>
        `This is task ${number} of 3 of ${key}. The attached plan covers all tasks: build **only this one**. ` +
        'The tasks it waits for are merged, so where their code differs from the plan, follow the code. ' +
        'Where this text differs from the plan, follow this text.';

      // NOTE: the plan the gate is for, as the model reads it
      function plans(ticket: PipelineTicket, parts: unknown): void {
        model.listProposedRows.mockResolvedValue([{ ticket_id: ticket.id, parts }]);
      }

      // NOTE: the ids of the tasks, in the order they were created
      async function createdIds(): Promise<string[]> {
        const created: PipelineTicket[] = await Promise.all(
          model.create.mock.results.map(({ value }) => value),
        );

        const ids: string[] = created.map(({ id }) => id);

        return ids;
      }

      beforeEach(function () {
        model.create.mockImplementation(async () =>
          buildPipelineTicket({ status: 'ready', station: 'intake' }),
        );
      });

      it.each<{
        name: string;
        kind: Gate['kind'];
        parts: unknown;
        input: DecideGateInput;
        message: (id: string) => string;
      }>([
        {
          name: 'an approval of a plan with parts without split',
          kind: 'plan_approval',
          parts: buildReportedParts(2),
          input: { status: 'approved' },
          message: () =>
            "The plan has tasks: say with 'split' whether to split the ticket or build it as one",
        },
        ...[true, false].flatMap((split) => [
          {
            name: `split ${split} for a plan without parts`,
            kind: 'plan_approval' as const,
            parts: null,
            input: { status: 'approved' as const, split },
            message: (): string => 'The plan has no tasks; leave split out',
          },
          {
            name: `split ${split} with changes requested`,
            kind: 'plan_approval' as const,
            parts: buildReportedParts(2),
            input: { status: 'changes_requested' as const, split },
            message: (): string => 'Split can only be sent with an approval',
          },
          {
            name: `split ${split} at a code_review`,
            kind: 'code_review' as const,
            parts: null,
            input: { status: 'approved' as const, split },
            message: (id: string): string =>
              `Gate '${id}' is a code_review gate; split can only be sent at a plan_approval gate`,
          },
        ]),
      ])('should refuse $name and write nothing', async function ({ kind, parts, input, message }) {
        const { gate, ticket } = waitingAt(kind);

        plans(ticket, parts);

        await expect(orchestrator.decideGate(decisionFor(gate), input)).rejects.toEqual(
          new BadRequestError(message(gate.id)),
        );

        expect(model.clearApproved).not.toHaveBeenCalled();
        expect(model.decideGate).not.toHaveBeenCalled();
        expect(model.create).not.toHaveBeenCalled();
        expect(model.updateState).not.toHaveBeenCalled();
      });

      it('should build as one with split false, and create no task', async function () {
        const { gate, ticket } = waitingAt('plan_approval');

        plans(ticket, buildReportedParts(2));

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved', split: false });

        expect(model.create).not.toHaveBeenCalled();
        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          ticket.key,
          'build',
          1,
          undefined,
        );
      });

      it("should create one task per part with the epic's fields and own pipeline copy, in the gate's transaction", async function () {
        const { gate, ticket } = waitingAt('plan_approval');
        const { type, origin, risk, organization }: PipelineTicket = ticket;
        const { tags, priority, project_id }: PipelineTicket = ticket;
        const shared: Partial<PipelineTicket> = {
          type,
          origin,
          risk,
          organization,
          tags,
          priority,
          project_id,
        };

        const parts: Record<string, unknown>[] = [
          buildReportedPart({ title: 'First' }),
          buildReportedPart({ title: 'Second', start_by_hand: true }),
          buildReportedPart({ title: 'Third', waits_for: [1, 2] }),
        ];

        plans(ticket, parts);

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved', split: true });

        const [first, second, third]: string[] = await createdIds();

        expect(model.create.mock.calls).toEqual(
          parts.map(({ title, description, done, repositories, start_by_hand = false }, index) => [
            {
              ...shared,
              title,
              description: `${boundary(index + 1, ticket.key)}\n\n${description}`,
              dod: done,
              repositories,
            },
            ticket.user_id,
            ticket.copy,
            { parent_id: ticket.id, part_number: index + 1, start_by_hand },
          ]),
        );

        expect(model.replaceWaits.mock.calls).toEqual([
          [first, [], ticket.user_id],
          [second, [], ticket.user_id],
          [third, [first, second], ticket.user_id],
        ]);

        expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          { status: 'in_progress', station: 'plan', risk: 'R2' },
          ticket.runs,
          expect.any(Number),
        );

        expect(model.createRun).not.toHaveBeenCalled();
      });

      it('should give each task the latest plan and what is no plan, and no older plan', async function () {
        const { gate, ticket } = waitingAt('plan_approval');
        const inputs: CreateArtifactInput[] = [
          { type: 'plan', name: 'Old plan', content: 'Old' },
          { type: 'design', name: 'Brief', content: 'Brief' },
          { type: 'plan', name: 'Plan', content: 'New' },
        ];

        const [older, brief, latest]: ArtifactSummary[] = inputs.map((input) =>
          buildArtifactSummary(buildArtifact(input)),
        );

        plans(ticket, buildReportedParts(2));
        model.listArtifacts.mockResolvedValue([older, brief, latest]);

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved', split: true });

        const [first, second]: string[] = await createdIds();

        expect(model.attachArtifacts).toHaveBeenCalledExactlyOnceWith(
          [first, second],
          [brief.id, latest.id],
          ticket.user_id,
        );
      });

      it('should fail the decision when the second task cannot be created, and start nothing', async function () {
        const { gate, ticket } = waitingAt('plan_approval');
        const err: Error = new Error('connection lost');

        plans(ticket, buildReportedParts(3));
        model.create
          .mockResolvedValueOnce(buildPipelineTicket({ status: 'ready', station: 'intake' }))
          .mockRejectedValueOnce(err);

        await expect(
          orchestrator.decideGate(decisionFor(gate), { status: 'approved', split: true }),
        ).rejects.toBe(err);

        expect(model.transaction).toHaveBeenCalledOnce();
        expect(model.updateState).not.toHaveBeenCalled();
        expect(model.listParts).not.toHaveBeenCalled();
        expect(publishStationRequested).not.toHaveBeenCalled();
      });

      it('should start the tasks that wait for nothing after the commit', async function () {
        const { gate, ticket } = waitingAt('plan_approval');
        const task: PipelineTicket = buildPipelineTicket({
          status: 'ready',
          station: 'intake',
          parent_id: ticket.id,
        });

        plans(ticket, buildReportedParts(2));
        model.getByIdForUpdate
          .mockResolvedValueOnce(ticket)
          .mockResolvedValueOnce({ ...ticket, status: 'in_progress', gate: undefined })
          .mockResolvedValueOnce(task);

        model.listParts.mockResolvedValue([
          buildPartRow(ticket.id, { id: task.id }),
          buildPartRow(ticket.id, { number: 2, waits: [{ status: 'ready', part_number: 1 }] }),
        ]);

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved', split: true });

        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          task.id,
          task.key,
          'build',
          1,
          undefined,
        );

        expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(
          context,
          expect.objectContaining({ ticket_id: task.id, station: 'build' }),
        );
      });

      it('should answer the decision also when the tasks cannot be started', async function () {
        const { gate, ticket } = waitingAt('plan_approval');
        const err: Error = new Error('connection lost');

        plans(ticket, buildReportedParts(2));
        model.getByIdForUpdate.mockResolvedValueOnce(ticket).mockRejectedValueOnce(err);

        const decided: Gate = await orchestrator.decideGate(decisionFor(gate), {
          status: 'approved',
          split: true,
        });

        expect(decided.status).toBe('approved');
        expect(logger.error).toHaveBeenCalledExactlyOnceWith(
          { context, ticket_id: ticket.id, err },
          'Failed to start the tasks of an epic, the next sweep tries again',
        );
      });
    });

    describe('When it is a ui_check gate', function () {
      it.each([
        { status: 'approved', comment: undefined, station: 'review', attempt: 1 },
        {
          status: 'changes_requested',
          comment: '### Board, desktop\nToo wide',
          station: 'build',
          attempt: 2,
        },
      ] as const)(
        'should request $station once it is $status, and publish it after the commit',
        async function ({ status, comment, station, attempt }) {
          const { gate, ticket } = waitingAt('ui_check');
          const input: DecideGateInput = { status, ...(comment && { comment }) };

          await orchestrator.decideGate(decisionFor(gate), input);

          expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(gate.id, input, userId);
          expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
            ticket.id,
            ticket.key,
            station,
            attempt,
            undefined,
          );
          expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
            ticket.id,
            { status: 'in_progress', station, risk: 'R2' },
            expect.any(Array),
            expect.any(Number),
          );
          expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(
            context,
            expect.objectContaining({ ticket_id: ticket.id, station, attempt }),
          );
          expect(pullRequests.close).not.toHaveBeenCalled();
        },
      );

      it('should cancel the ticket on a rejection, then close its pull requests', async function () {
        const { gate, ticket } = waitingAt('ui_check');

        model.listPullRequests.mockResolvedValue([buildPullRequest()]);

        await orchestrator.decideGate(decisionFor(gate), { status: 'rejected' });

        expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          { status: 'cancelled', station: 'build', risk: 'R2' },
          expect.any(Array),
          expect.any(Number),
        );
        expect(pullRequests.close).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ticket_id: ticket.id }),
          ticket.id,
        );
        expect(publishStationRequested).not.toHaveBeenCalled();
      });

      it.each([
        { name: 'no comment', comment: undefined },
        { name: 'an empty comment', comment: '' },
        { name: 'a comment of only spaces', comment: ' \n ' },
      ])(
        'should answer bad request for changes_requested with $name, and change nothing',
        async function ({ comment }) {
          const { gate } = waitingAt('ui_check');

          await expect(
            orchestrator.decideGate(decisionFor(gate), { status: 'changes_requested', comment }),
          ).rejects.toEqual(
            new BadRequestError(`Gate '${gate.id}' needs a comment that says what to change`),
          );
          expect(model.transaction).not.toHaveBeenCalled();
          expect(model.decideGate).not.toHaveBeenCalled();
        },
      );
    });

    describe('When it is a budget gate', function () {
      beforeEach(function () {
        env.BUDGET_TICKET_CAP_USD = 1;
        model.getCost.mockResolvedValue(1.5);
      });

      afterEach(function () {
        env.BUDGET_TICKET_CAP_USD = undefined;
      });

      it('should request the held run, raise the cap and publish it after the commit', async function () {
        const { gate, ticket } = waitingAt('budget');

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved' });

        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          ticket.key,
          'build',
          2,
          undefined,
        );
        expect(model.raiseCostCap).toHaveBeenCalledExactlyOnceWith(ticket.id, 1);
        expect(model.createGate).not.toHaveBeenCalled();
        expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          { status: 'in_progress', station: 'build', risk: 'R2' },
          expect.any(Array),
          expect.any(Number),
        );
        expect(publishStationRequested).toHaveBeenCalledExactlyOnceWith(
          context,
          expect.objectContaining({ ticket_id: ticket.id, station: 'build', attempt: 2 }),
        );
      });

      it('should request the held run without raising the cap once BUDGET_TICKET_CAP_USD is unset', async function () {
        const { gate, ticket } = waitingAt('budget');

        env.BUDGET_TICKET_CAP_USD = undefined;

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved' });

        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          ticket.key,
          'build',
          2,
          undefined,
        );
        expect(model.raiseCostCap).not.toHaveBeenCalled();
        expect(model.getCost).not.toHaveBeenCalled();
      });

      it('should cancel the ticket on a rejection, then close its pull requests', async function () {
        const { gate, ticket } = waitingAt('budget');

        model.listPullRequests.mockResolvedValue([buildPullRequest()]);

        await orchestrator.decideGate(decisionFor(gate), { status: 'rejected' });

        expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          { status: 'cancelled', station: 'build', risk: 'R2' },
          expect.any(Array),
          expect.any(Number),
        );
        expect(pullRequests.close).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ticket_id: ticket.id }),
          ticket.id,
        );
        expect(model.raiseCostCap).not.toHaveBeenCalled();
      });

      it('should answer conflict for a rejection once a pull request is merged, and change nothing', async function () {
        const { gate, ticket } = waitingAt('budget');

        await expect(
          orchestrator.decideGate(decisionFor(gate), { status: 'rejected' }),
        ).rejects.toEqual(
          new ConflictError(
            `Ticket '${ticket.id}' has a merged pull request; it cannot be cancelled`,
          ),
        );
        expect(model.updateState).not.toHaveBeenCalled();
        expect(pullRequests.close).not.toHaveBeenCalled();
      });

      it('should answer bad request for changes_requested, and not lock the ticket', async function () {
        const { gate } = waitingAt('budget');

        await expect(
          orchestrator.decideGate(decisionFor(gate), { status: 'changes_requested' }),
        ).rejects.toEqual(
          new BadRequestError(
            `Gate '${gate.id}' is a budget gate; it can only be approved or rejected`,
          ),
        );
        expect(model.transaction).not.toHaveBeenCalled();
        expect(model.decideGate).not.toHaveBeenCalled();
      });
    });
  });

  describe("When a run ends with the ticket's spend at its cap", function () {
    // NOTE: an R1 ticket whose plan run is running, so its success requests build
    function planning(): { ticket: PipelineTicket; run: Run } {
      const run: Run = buildRun({ station: 'plan', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        risk: { level: 'R1' },
        runs: [run],
      });

      reads(ticket);

      return { ticket, run };
    }

    beforeEach(function () {
      env.BUDGET_TICKET_CAP_USD = 1;
      model.getCost.mockResolvedValue(1.5);
    });

    afterEach(function () {
      env.BUDGET_TICKET_CAP_USD = undefined;
    });

    it('should wait at a budget gate at build, request no run, and read the cost after the run saved its own', async function () {
      const { ticket, run } = planning();

      await report(ticket, run, { status: 'succeeded', usage: { cost: 1.5 } });

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'budget');
      expect(model.createRun).not.toHaveBeenCalled();
      expect(publishStationRequested).not.toHaveBeenCalled();
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'waiting', station: 'build', risk: 'R1' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(model.updateRun.mock.invocationCallOrder[0]).toBeLessThan(
        model.getCost.mock.invocationCallOrder[0],
      );
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ ticket_id: ticket.id, cost_usd: 1.5, cap_usd: 1 }),
        'Ticket moved',
      );
    });

    it('should request build when the cost is under the cap', async function () {
      const { ticket, run } = planning();

      model.getCost.mockResolvedValue(0.5);

      await report(ticket, run, { status: 'succeeded' });

      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'build',
        1,
        undefined,
      );
      expect(model.createGate).not.toHaveBeenCalled();
    });

    it('should request build without reading the cost when no cap is set', async function () {
      const { ticket, run } = planning();

      env.BUDGET_TICKET_CAP_USD = undefined;

      await report(ticket, run, { status: 'succeeded' });

      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'build',
        1,
        undefined,
      );
      expect(model.getCost).not.toHaveBeenCalled();
    });
  });

  describe('When forge merges a ticket', function () {
    // NOTE: an R0 ticket whose review run reports approve, and the ticket as the merge reads it after
    function approving(locked: Partial<PipelineTicket> = {}): {
      ticket: PipelineTicket;
      run: Run;
      output: Record<string, unknown>;
    } {
      const run: Run = buildRun({ station: 'review', status: 'running' });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R0' },
        runs: [run],
      });
      const output: Record<string, unknown> = { result: { reviews: [approve] } };
      const reviewed: PipelineTicket = {
        ...ticket,
        runs: [{ ...run, status: 'succeeded' }],
        ...locked,
      };

      reads(ticket);
      model.getByIdForUpdate.mockResolvedValueOnce(ticket).mockResolvedValueOnce(reviewed);

      return { ticket, run, output };
    }

    it('should finish the ticket at deploy once every pull request merged', async function () {
      const { ticket, run, output } = approving();

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.transaction).toHaveBeenCalledTimes(2);
      expect(model.getByIdForUpdate).toHaveBeenLastCalledWith(ticket.id, false);
      expect(model.updateState).toHaveBeenLastCalledWith(
        ticket.id,
        { status: 'done', station: 'deploy', risk: 'R0' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(model.createGate).not.toHaveBeenCalled();
    });

    it('should wait at a new code_review gate when a pull request failed to merge, on R0 too', async function () {
      const { ticket, run, output } = approving();

      pullRequests.merge.mockResolvedValue(false);
      model.listPullRequests.mockResolvedValue([buildPullRequest()]);

      await report(ticket, run, { ...output, status: 'succeeded' });

      expect(model.updateState).toHaveBeenLastCalledWith(
        ticket.id,
        { status: 'waiting', station: 'review', risk: 'R0' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
    });

    it.each([
      { name: 'the hook finished it first', locked: { status: 'done', station: 'deploy' } },
      { name: 'it was cancelled', locked: { status: 'cancelled' } },
    ] as const)(
      'should log and drop its result when $name, and answer no error',
      async function ({ locked }) {
        const { ticket, run, output } = approving(locked);

        pullRequests.merge.mockResolvedValue(false);
        model.listPullRequests.mockResolvedValue([buildPullRequest()]);
        model.listPullRequests.mockResolvedValue([buildPullRequest()]);

        await expect(
          report(ticket, run, { ...output, status: 'succeeded' }),
        ).resolves.toMatchObject({
          changed: true,
        });

        expect(model.updateState).toHaveBeenCalledTimes(1);
        expect(model.createGate).not.toHaveBeenCalled();
        expect(logger.info).toHaveBeenCalledWith(
          { context, ticket_id: ticket.id },
          'Dropped the merge of a ticket that moved on',
        );
      },
    );

    it('should leave the ticket merge-pending and log it when the merge throws', async function () {
      const { ticket, run, output } = approving();
      const err: Error = new Error('connection lost');

      pullRequests.merge.mockRejectedValue(err);

      await expect(report(ticket, run, { ...output, status: 'succeeded' })).resolves.toMatchObject({
        changed: true,
      });

      expect(model.transaction).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ ticket_id: ticket.id, err }),
        'Failed to merge the pull requests; the sweep merges them again',
      );
    });
  });

  describe('When a ticket merged on GitHub is posted to Slack', function () {
    const message = { channel: 'deploys', channel_id: 'C012345678', ts: '1700000000.000100' };
    const delivery: MergedDelivery = {
      delivery_id: randomUUID(),
      repository: 'Grey-Mother/forge',
      number: 87,
      merged_by: 'octocat',
    };
    const post = vi.fn();
    let ticket: PipelineTicket;
    let open: Run;

    // NOTE: the ticket as the database keeps it, so each lock reads what the last move saved
    beforeEach(function () {
      open = buildRun({ station: 'build', status: 'running' });
      ticket = buildPipelineTicket({ station: 'build', runs: [open], risk: { level: 'R1' } });
      orchestrator = wire({ post } as unknown as SlackClient);

      const pull: PullRequestRow = buildPullRequest({ ticket_id: ticket.id });

      model.saveDelivery.mockResolvedValue(true);
      model.getPullRequest.mockResolvedValue(pull);
      model.listPullRequests.mockResolvedValue([pull]);
      model.getByIdForUpdate.mockImplementation(async () => ticket);
      model.createRun.mockImplementation(async (_ticketId, _ticketKey, station, attempt) => {
        const run: Run = buildRun({ station, attempt });

        ticket = { ...ticket, runs: [...ticket.runs, run] };

        return run;
      });
      model.updateRun.mockImplementation(async (id: string, { status }: RunReport) => {
        const runs: Run[] = ticket.runs.map((run) => (run.id === id ? { ...run, status } : run));

        ticket = { ...ticket, runs };

        return runs.find((run) => run.id === id);
      });
      model.updateState.mockImplementation(async (id: string, state: TicketState) => {
        ticket = { ...ticket, status: state.status, station: state.station };

        return buildTicket({ id, ...state, runs: ticket.runs.map(toRecord) });
      });
    });

    it('should end the open run, post once, keep the message on a deploy run and finish', async function () {
      post.mockResolvedValue(message);

      await orchestrator.mergedOnGitHub(context, delivery);
      await orchestrator.close();

      expect(post).toHaveBeenCalledOnce();
      expect(model.updateRun).toHaveBeenCalledWith(
        open.id,
        expect.objectContaining({
          status: 'failed',
          reason: 'the ticket was merged before this run ended',
        }),
        expect.any(Number),
      );
      expect(model.updateRun).toHaveBeenLastCalledWith(
        ticket.runs[1].id,
        expect.objectContaining({ status: 'succeeded', output: { result: message }, cost_usd: 0 }),
        expect.any(Number),
      );
      expect(ticket).toMatchObject({ status: 'done', station: 'deploy' });
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    // NOTE: the ticket as the sweep finds it, two minutes after its post was left open
    async function sweepPost(): Promise<void> {
      const run: Run = ticket.runs[ticket.runs.length - 1];
      const modified: number = Date.now() - Slack.POST_OVERDUE_MS - 1;

      ticket = { ...ticket, runs: [...ticket.runs.slice(0, -1), { ...run, modified }] };
      model.listOverdueRuns.mockResolvedValueOnce([{ id: run.id, ticket_id: ticket.id }]);

      await orchestrator.sweep();
    }

    it('should not try a refused post again, but finish with the reason on the run', async function () {
      post.mockRejectedValue(new Error('Slack refused it: not_in_channel'));

      await orchestrator.mergedOnGitHub(context, delivery);
      await orchestrator.close();

      expect(post).toHaveBeenCalledOnce();
      expect(model.updateRun).toHaveBeenLastCalledWith(
        ticket.runs[1].id,
        expect.objectContaining({
          status: 'failed',
          reason: 'Slack refused it: not_in_channel',
          cost_usd: 0,
        }),
        expect.any(Number),
      );
      expect(ticket).toMatchObject({ status: 'done', station: 'deploy' });
      expect(publishStationRequested).not.toHaveBeenCalled();
    });

    it('should leave a post open while Slack is down, and post again from the sweep', async function () {
      post.mockRejectedValueOnce(new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED'));
      post.mockResolvedValue(message);

      await orchestrator.mergedOnGitHub(context, delivery);
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());

      expect(post).toHaveBeenCalledOnce();
      expect(ticket).toMatchObject({ status: 'in_progress', station: 'deploy' });
      expect(ticket.runs[1].status).toBe('running');

      await sweepPost();
      await orchestrator.close();

      expect(post).toHaveBeenCalledTimes(2);
      expect(ticket.runs.map(({ status }) => status)).toEqual(['failed', 'failed', 'succeeded']);
      expect(ticket).toMatchObject({ status: 'done', station: 'deploy' });
    });

    it('should finish with the reason when Slack is still down the second time', async function () {
      post.mockRejectedValue(new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED'));

      await orchestrator.mergedOnGitHub(context, delivery);
      await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());
      await sweepPost();
      await orchestrator.close();

      expect(post).toHaveBeenCalledTimes(2);
      expect(model.updateRun).toHaveBeenLastCalledWith(
        ticket.runs[2].id,
        expect.objectContaining({ status: 'failed', reason: 'connect ECONNREFUSED' }),
        expect.any(Number),
      );
      expect(ticket).toMatchObject({ status: 'done', station: 'deploy' });
    });

    it('should save a post again after the database drops, without posting again', async function () {
      vi.useFakeTimers();

      try {
        post.mockImplementation(async () => {
          model.getByIdForUpdate.mockRejectedValueOnce(new Error('connection lost'));

          return message;
        });

        await orchestrator.mergedOnGitHub(context, delivery);
        await vi.advanceTimersByTimeAsync(Slack.SAVE_DELAY_MS);
        await orchestrator.close();
      } finally {
        vi.useRealTimers();
      }

      expect(post).toHaveBeenCalledOnce();
      expect(ticket).toMatchObject({ status: 'done', station: 'deploy' });
    });

    it('should not wait for Slack, but finish the post before it closes', async function () {
      const slack: PromiseWithResolvers<typeof message> = Promise.withResolvers();

      post.mockReturnValue(slack.promise);

      await orchestrator.mergedOnGitHub(context, delivery);

      expect(ticket).toMatchObject({ status: 'in_progress', station: 'deploy' });

      const closing: Promise<void> = orchestrator.close();

      slack.resolve(message);
      await closing;

      expect(ticket).toMatchObject({ status: 'done', station: 'deploy' });
    });
  });

  describe('When an epic waits for its tasks', function () {
    interface PartSpec {
      status?: TicketStatus;
      station?: PipelineTicket['station'];
      waits_for?: number[];
      start_by_hand?: boolean;
    }

    const post = vi.fn();

    let tickets: Map<string, PipelineTicket>;
    let specs: PartSpec[];
    let partIds: string[];
    let epic: PipelineTicket;
    let isPaused: boolean;

    function statusOf(number: number): TicketStatus {
      const { status }: PipelineTicket = tickets.get(partIds[number - 1])!;

      return status;
    }

    // NOTE: the rows as the database would answer them now, from the tickets as they were last saved
    function rows(): PartRow[] {
      const parts: PartRow[] = specs.map(({ waits_for = [], start_by_hand = false }, index) => {
        const { id, status, station }: PipelineTicket = tickets.get(partIds[index])!;
        const waits: PartRow['waits'] = waits_for.map((number) => ({
          status: statusOf(number),
          part_number: number,
        }));

        const row: PartRow = buildPartRow(epic.id, {
          id,
          number: index + 1,
          status,
          station,
          start_by_hand,
          parts_paused: isPaused,
          waits,
        });

        return row;
      });

      return parts;
    }

    function linksOf(id: string): LinkedTicket[] {
      const { waits_for = [] }: PartSpec = specs[partIds.indexOf(id)] ?? {};
      const linked: LinkedTicket[] = waits_for.map((number) =>
        buildLinkedTicket({ id: partIds[number - 1], status: statusOf(number) }),
      );

      return linked;
    }

    function splits(...parts: PartSpec[]): void {
      specs = parts;
      partIds = parts.map(({ status = 'ready', station = 'intake' }) => {
        const part: PipelineTicket = buildPipelineTicket({
          status,
          station,
          parent_id: epic.id,
          risk: { level: 'R1' },
        });

        tickets.set(part.id, part);

        return part.id;
      });
    }

    function epicState(): Pick<PipelineTicket, 'status' | 'station'> {
      const { status, station }: PipelineTicket = tickets.get(epic.id)!;

      return { status, station };
    }

    function startedParts(): unknown[] {
      const started: unknown[] = model.createRun.mock.calls
        .filter(([id]) => partIds.includes(id))
        .map(([id, , station, attempt]) => [partIds.indexOf(id) + 1, station, attempt]);

      return started;
    }

    function mockReads(): void {
      model.listOverdueRuns.mockResolvedValue([]);
      model.listOpenParents.mockResolvedValue([epic.id]);
      model.listPullRequests.mockResolvedValue([]);
      model.getByIdForUpdate.mockImplementation(async (id: string) => tickets.get(id));
      model.listParts.mockImplementation(async () => rows());
      model.listWaitsFor.mockImplementation(async (id: string) => linksOf(id));
    }

    function mockRunWrites(): void {
      model.createRun.mockImplementation(async (id: string, _key, station, attempt) => {
        const ticket: PipelineTicket = tickets.get(id)!;
        const run: Run = buildRun({ station, attempt });

        tickets.set(id, { ...ticket, runs: [...ticket.runs, run] });

        return run;
      });

      model.updateRun.mockImplementation(async (runId: string, { status }: RunReport) => {
        const ticket: PipelineTicket = [...tickets.values()].find(({ runs }) =>
          runs.some(({ id }) => id === runId),
        )!;

        const runs: Run[] = ticket.runs.map((run) => (run.id === runId ? { ...run, status } : run));
        const updated: Run | undefined = runs.find(({ id }) => id === runId);

        tickets.set(ticket.id, { ...ticket, runs });

        return updated;
      });
    }

    function mockTicketWrites(): void {
      model.update.mockImplementation(async (id: string, input: UpdateTicketInput) => {
        const { parts_paused = isPaused }: UpdateTicketInput = input;
        const updated: Ticket = buildTicket({ id });

        isPaused = parts_paused;

        return updated;
      });

      model.updateState.mockImplementation(async (id: string, state: TicketState) => {
        const { status, station }: TicketState = state;
        const ticket: PipelineTicket = { ...tickets.get(id)!, status, station };
        const { key, title }: PipelineTicket = epic;

        const updated: Ticket = buildTicket({
          id,
          status,
          station,
          runs: ticket.runs.map(toRecord),
          ...(ticket.parent_id && {
            parent: { id: epic.id, key, title, status: epic.status, parts_total: specs.length },
          }),
        });

        tickets.set(id, ticket);

        return updated;
      });
    }

    beforeEach(function () {
      tickets = new Map();
      isPaused = false;
      epic = buildPipelineTicket({
        status: 'in_progress',
        station: 'plan',
        runs: [buildRun({ station: 'plan', status: 'succeeded' })],
      });

      tickets.set(epic.id, epic);

      mockReads();
      mockRunWrites();
      mockTicketWrites();
    });

    it.each<{ name: string; parts: PartSpec[]; paused?: boolean; started: unknown[] }>([
      {
        name: 'the tasks that wait for nothing or for done tasks, at build',
        parts: [{ status: 'done' }, { waits_for: [1] }, {}, { waits_for: [1, 3] }],
        started: [
          [2, 'build', 1],
          [3, 'build', 1],
        ],
      },
      {
        name: 'no task that a person starts by hand',
        parts: [{ start_by_hand: true }, { waits_for: [1] }],
        started: [],
      },
      { name: 'no task while the epic is paused', parts: [{}, {}], paused: true, started: [] },
      {
        name: 'no task behind one that failed',
        parts: [{ status: 'failed', station: 'plan' }, { waits_for: [1] }],
        started: [],
      },
      {
        name: 'no task behind one that waits at ui_check',
        parts: [{ status: 'waiting', station: 'build' }, { waits_for: [1] }],
        started: [],
      },
      {
        name: 'no task behind one that was cancelled',
        parts: [{ status: 'cancelled', station: 'build' }, { waits_for: [1] }],
        started: [],
      },
    ])('should start $name from a sweep', async function ({ parts, paused = false, started }) {
      isPaused = paused;
      splits(...parts);

      await orchestrator.sweep();
      await orchestrator.sweep();

      expect(startedParts()).toEqual(started);
      expect(publishStationRequested).toHaveBeenCalledTimes(started.length);
      expect(epicState()).toEqual({ status: 'in_progress', station: 'plan' });
    });

    it.each<{ status: TicketStatus; station: PipelineTicket['station'] }>([
      { status: 'cancelled', station: 'plan' },
      { status: 'waiting', station: 'plan' },
      { status: 'in_progress', station: 'build' },
    ])('should start nothing of an epic that is $status at $station', async function (state) {
      splits({});
      tickets.set(epic.id, { ...epic, ...state });

      await orchestrator.sweep();

      expect(startedParts()).toEqual([]);
      expect(epicState()).toEqual(state);
    });

    it('should leave a ticket at plan that has an open run, or no tasks, as it is', async function () {
      splits();

      await orchestrator.sweep();

      splits({});
      tickets.set(epic.id, { ...epic, runs: [buildRun({ station: 'plan', status: 'running' })] });

      await orchestrator.sweep();

      expect(model.updateState).not.toHaveBeenCalled();
    });

    it.each<{ name: string; statuses: TicketStatus[]; paused: boolean; expected: unknown }>(
      [false, true].flatMap((paused) => [
        {
          name: 'done when all are done',
          statuses: ['done', 'done'] as TicketStatus[],
          paused,
          expected: { status: 'done', station: 'deploy' },
        },
        {
          name: 'done when one is done and the rest cancelled',
          statuses: ['cancelled', 'done'] as TicketStatus[],
          paused,
          expected: { status: 'done', station: 'deploy' },
        },
        {
          name: 'cancelled when all are cancelled',
          statuses: ['cancelled', 'cancelled'] as TicketStatus[],
          paused,
          expected: { status: 'cancelled', station: 'plan' },
        },
      ]),
    )(
      'should end the epic as $name, paused $paused',
      async function ({ statuses, paused, expected }) {
        isPaused = paused;
        splits(...statuses.map((status) => ({ status })));

        await orchestrator.sweep();

        expect(epicState()).toEqual(expected);
      },
    );

    it('should end the epic when a person cancels its last open task', async function () {
      splits({ status: 'done' }, { status: 'waiting', station: 'build' });

      await orchestrator.update(requestFor(partIds[1]), { status: 'cancelled' });

      expect(epicState()).toEqual({ status: 'done', station: 'deploy' });
    });

    it('should end the epic and post once when the last task is reported merged twice', async function () {
      const delivery: MergedDelivery = {
        delivery_id: randomUUID(),
        repository: 'Grey-Mother/forge',
        number: 87,
        merged_by: 'octocat',
      };

      splits({ status: 'done' }, { status: 'waiting', station: 'review' });
      orchestrator = wire({ post } as unknown as SlackClient);

      const pull: PullRequestRow = buildPullRequest({ ticket_id: partIds[1] });

      post.mockResolvedValue({ channel: 'deploys', channel_id: 'C012345678', ts: '1.1' });
      model.saveDelivery.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      model.getPullRequest.mockResolvedValue(pull);
      model.listPullRequests.mockResolvedValue([pull]);

      await orchestrator.mergedOnGitHub(context, delivery);
      await orchestrator.mergedOnGitHub(context, delivery);
      await vi.waitFor(() => expect(epicState().status).toBe('done'));
      await orchestrator.close();

      // NOTE: the task's own message, then the epic's
      expect(post).toHaveBeenCalledTimes(2);
      expect(epicState()).toEqual({ status: 'done', station: 'deploy' });
    });

    it('should end the epic and post once when the last report of its last task comes twice', async function () {
      splits({ status: 'done' }, { status: 'in_progress', station: 'review' });
      orchestrator = wire({ post } as unknown as SlackClient);

      const run: Run = buildRun({ station: 'review', status: 'running' });
      const task: PipelineTicket = {
        ...tickets.get(partIds[1])!,
        risk: { level: 'R0' },
        runs: [run],
      };

      const body: RunReportBody = { status: 'succeeded', result: { reviews: [approve] } };

      tickets.set(task.id, task);
      post.mockResolvedValue({ channel: 'deploys', channel_id: 'C012345678', ts: '1.1' });
      model.listPullRequests.mockResolvedValue([
        buildPullRequest({ ticket_id: task.id, merged: Date.now() }),
      ]);

      await report(task, run, body);
      await report(task, run, body);
      await vi.waitFor(() => expect(epicState().status).toBe('done'));
      await report(task, run, body);
      await orchestrator.sweep();
      await orchestrator.close();

      const epicRuns: unknown[][] = model.createRun.mock.calls.filter(([id]) => id === epic.id);

      // NOTE: the task's own message, then the epic's
      expect(post).toHaveBeenCalledTimes(2);
      expect(epicRuns).toHaveLength(1);
      expect(epicState()).toEqual({ status: 'done', station: 'deploy' });
    });

    it.each<{ name: string; parts_paused: boolean; started: unknown[] }>([
      { name: 'start what is ready', parts_paused: false, started: [[1, 'build', 1]] },
      { name: 'start nothing', parts_paused: true, started: [] },
    ])(
      'should $name when a person sets parts_paused $parts_paused',
      async function ({ parts_paused, started }) {
        isPaused = !parts_paused;
        splits({}, { waits_for: [1] });
        model.hasParts.mockResolvedValue(true);

        await orchestrator.update(requestFor(epic.id), { parts_paused });

        expect(startedParts()).toEqual(started);
      },
    );

    describe('and Slack is set', function () {
      const message: SlackMessage = { channel: 'deploys', channel_id: 'C012345678', ts: '1.1' };

      function lastRun(): Run {
        const { runs }: PipelineTicket = tickets.get(epic.id)!;
        const last: Run = runs[runs.length - 1];

        return last;
      }

      // NOTE: the epic as the sweep finds it, two minutes after its post was left open
      async function sweepPost(): Promise<void> {
        const { id }: Run = lastRun();
        const ticket: PipelineTicket = tickets.get(epic.id)!;
        const modified: number = Date.now() - Slack.POST_OVERDUE_MS - 1;
        const runs: Run[] = ticket.runs.map((run) => (run.id === id ? { ...run, modified } : run));

        tickets.set(epic.id, { ...ticket, runs });
        model.listOverdueRuns.mockResolvedValueOnce([{ id, ticket_id: epic.id }]);

        await orchestrator.sweep();
      }

      beforeEach(function () {
        post.mockResolvedValue(message);
        orchestrator = wire({ post } as unknown as SlackClient);
      });

      it.each<{ name: string; statuses: TicketStatus[]; counts: string }>([
        { name: 'done', statuses: ['done', 'done'], counts: '2 of 2 tasks merged' },
        {
          name: 'done or cancelled',
          statuses: ['done', 'cancelled', 'done'],
          counts: '2 of 3 tasks merged, 1 cancelled',
        },
      ])(
        'should post once that the epic is done when all are $name',
        async function ({ statuses, counts }) {
          splits(...statuses.map((status) => ({ status })));

          await orchestrator.sweep();
          await orchestrator.close();

          const [[text]]: unknown[][] = post.mock.calls;

          expect(post).toHaveBeenCalledOnce();
          expect(text).toContain(` is done, ${counts}: `);
          expect(epicState()).toEqual({ status: 'done', station: 'deploy' });
        },
      );

      it('should post nothing for a cancelled epic', async function () {
        splits({ status: 'cancelled' });

        await orchestrator.sweep();
        await orchestrator.close();

        expect(post).not.toHaveBeenCalled();
        expect(epicState()).toEqual({ status: 'cancelled', station: 'plan' });
      });

      it('should post again from the sweep when Slack was down', async function () {
        splits({ status: 'done' });
        post.mockRejectedValueOnce(new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED'));

        await orchestrator.sweep();
        await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());

        expect(epicState()).toEqual({ status: 'in_progress', station: 'deploy' });

        await sweepPost();
        await orchestrator.close();

        expect(post).toHaveBeenCalledTimes(2);
        expect(epicState()).toEqual({ status: 'done', station: 'deploy' });
      });

      it('should leave the post open when its tasks cannot be read, and post from the sweep', async function () {
        const err: Error = new Error('connection lost');

        splits({ status: 'done' });
        model.listParts.mockResolvedValueOnce(rows()).mockRejectedValueOnce(err);

        await orchestrator.sweep();
        await vi.waitFor(() => expect(logger.error).toHaveBeenCalled());

        expect(post).not.toHaveBeenCalled();
        expect(logger.error).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ ticket_id: epic.id, err }),
          'Failed to post to Slack or to save how it went, the next sweep tries again',
        );

        expect(lastRun()).toMatchObject({ station: 'deploy', status: 'running' });

        await sweepPost();
        await orchestrator.close();

        expect(post).toHaveBeenCalledOnce();
        expect(epicState()).toEqual({ status: 'done', station: 'deploy' });
      });
    });

    it('should be left as it is by the sweeps of checks, reviews and merges, also when they are given it', async function () {
      splits({ status: 'waiting', station: 'build' });
      model.listChecksPending.mockResolvedValue([epic.id]);
      model.listMergePending.mockResolvedValue([epic.id]);
      model.listOpenCodeReviews.mockResolvedValue([
        buildGate({ ticket_id: epic.id, kind: 'code_review' }),
      ]);

      model.getById.mockResolvedValue(
        buildTicket({ id: epic.id, status: 'in_progress', station: 'plan' }),
      );

      await orchestrator.sweepChecks();
      await orchestrator.sweepReviews();
      await orchestrator.sweep();

      expect(model.updateState).not.toHaveBeenCalled();
      expect(model.createRun).not.toHaveBeenCalled();
      expect(pullRequests.merge).not.toHaveBeenCalled();
    });

    it('should wait for the lock of the epic, and skip a task whose lock is held until the next sweep', async function () {
      splits({}, {});
      model.getByIdForUpdate.mockImplementationOnce(async () => epic);
      model.getByIdForUpdate.mockImplementationOnce(async () => undefined);

      await orchestrator.sweep();

      expect(model.getByIdForUpdate.mock.calls).toEqual([
        [epic.id, false],
        [partIds[0], true],
        [partIds[1], true],
      ]);

      expect(startedParts()).toEqual([[2, 'build', 1]]);

      await orchestrator.sweep();

      expect(startedParts()).toEqual([
        [2, 'build', 1],
        [1, 'build', 1],
      ]);
    });

    it('should not start a task whose waits a person changed after its epic was read', async function () {
      splits({});
      model.listWaitsFor.mockResolvedValue([buildLinkedTicket({ status: 'in_progress' })]);

      await orchestrator.sweep();

      expect(startedParts()).toEqual([]);
    });

    it('should log a start that fails and still answer the cancel that led to it', async function () {
      const err: Error = new Error('connection lost');

      splits({ status: 'waiting', station: 'build' }, {});
      model.listParts.mockResolvedValueOnce([]).mockRejectedValueOnce(err);

      const answered: Ticket = await orchestrator.update(requestFor(partIds[0]), {
        status: 'cancelled',
      });

      expect(answered.id).toBe(partIds[0]);
      expect(statusOf(1)).toBe('cancelled');
      expect(startedParts()).toEqual([]);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { context, ticket_id: epic.id, err },
        'Failed to start the tasks of an epic, the next sweep tries again',
      );
    });

    it('should go on to the next epic when one fails in a sweep', async function () {
      const err: Error = new Error('connection lost');
      const failing: string = randomUUID();

      splits({});
      model.listOpenParents.mockResolvedValue([failing, epic.id]);
      model.getByIdForUpdate.mockRejectedValueOnce(err);

      await orchestrator.sweep();

      expect(startedParts()).toEqual([[1, 'build', 1]]);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { err, context: expect.objectContaining({ ticket_id: failing }) },
        'Failed to start the tasks of an epic',
      );

      expect(model.deleteRunEvents).toHaveBeenCalledOnce();
    });
  });

  describe('When GitHub reports a merged pull request', function () {
    const merged: MergedDelivery = {
      delivery_id: randomUUID(),
      repository: 'Grey-Mother/Forge',
      number: 87,
      merged_by: 'octocat',
    };

    // NOTE: a new delivery for the ticket's only pull request, with the ticket in this state
    function delivers(state: Partial<PipelineTicket>): PipelineTicket {
      const ticket: PipelineTicket = buildPipelineTicket(state);
      const pull: PullRequestRow = buildPullRequest({ ticket_id: ticket.id });

      model.saveDelivery.mockResolvedValue(true);
      model.getPullRequest.mockResolvedValue(pull);
      model.getByIdForUpdate.mockResolvedValue(ticket);
      model.listPullRequests.mockResolvedValue([pull]);
      model.decideGate.mockResolvedValue(buildGate({ ticket_id: ticket.id, status: 'approved' }));

      return ticket;
    }

    it('should lock the ticket a pull request moved to while the first lock was taken', async function () {
      const ended: PipelineTicket = buildPipelineTicket({ status: 'cancelled', station: 'review' });
      const ticket: PipelineTicket = delivers({ status: 'waiting', station: 'review' });
      const moved: PullRequestRow = buildPullRequest({ ticket_id: ticket.id });

      model.getPullRequest
        .mockResolvedValueOnce({ ...moved, ticket_id: ended.id })
        .mockResolvedValueOnce(moved);
      model.getByIdForUpdate.mockResolvedValueOnce(ended);

      await orchestrator.mergedOnGitHub(context, merged);

      expect(model.getByIdForUpdate.mock.calls).toEqual([
        [ended.id, false],
        [ticket.id, false],
      ]);
      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        expect.objectContaining({ status: 'done', station: 'deploy' }),
        expect.any(Array),
        expect.any(Number),
      );
    });

    // NOTE: unreachable over the API: a ticket with a succeeded build run is never back at plan
    it('should log a merge the ticket cannot take, record the pull request merged and not throw', async function () {
      const ticket: PipelineTicket = delivers({ status: 'in_progress', station: 'plan' });

      await expect(orchestrator.mergedOnGitHub(context, merged)).resolves.toBeUndefined();

      expect(model.setMerged).toHaveBeenCalledOnce();
      expect(model.updateState).not.toHaveBeenCalled();
      expect(model.decideGate).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        {
          context,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          status: 'in_progress',
          station: 'plan',
        },
        'Refused a pull request merged on GitHub that the ticket cannot take',
      );
    });

    it('should finish a ticket waiting at review and close its code_review gate as github:<login>', async function () {
      const gate: OpenGate = {
        id: randomUUID(),
        kind: 'code_review',
        created: new Date().toISOString(),
      };
      const ticket: PipelineTicket = delivers({ status: 'waiting', station: 'review', gate });

      await orchestrator.mergedOnGitHub(context, merged);

      // NOTE: read again under the ticket's lock, by the stored lower-cased repo
      expect(model.getPullRequest.mock.calls).toEqual([
        ['Grey-Mother/Forge', 87],
        ['grey-mother/forge', 87],
      ]);
      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
        gate.id,
        { status: 'approved' },
        'github:octocat',
      );
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'done', station: 'deploy' },
        [],
        expect.any(Number),
      );
    });

    it('should close the code_review gate as github when GitHub names no one', async function () {
      const gate: OpenGate = {
        id: randomUUID(),
        kind: 'code_review',
        created: new Date().toISOString(),
      };

      delivers({ status: 'waiting', station: 'review', gate });

      await orchestrator.mergedOnGitHub(context, { ...merged, merged_by: null });

      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
        gate.id,
        { status: 'approved' },
        'github',
      );
    });

    describe("When the ticket's spend is past its cap", function () {
      beforeEach(function () {
        env.BUDGET_TICKET_CAP_USD = 1;
        model.getCost.mockResolvedValue(1.5);
      });

      afterEach(function () {
        env.BUDGET_TICKET_CAP_USD = undefined;
      });

      it('should finish a ticket waiting at a budget gate and close the gate as github:<login>', async function () {
        const gate: OpenGate = {
          id: randomUUID(),
          kind: 'budget',
          created: new Date().toISOString(),
        };
        const ticket: PipelineTicket = delivers({ status: 'waiting', station: 'build', gate });

        await orchestrator.mergedOnGitHub(context, merged);

        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          { status: 'approved' },
          'github:octocat',
        );
        expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          { status: 'done', station: 'deploy' },
          [],
          expect.any(Number),
        );
      });
    });

    it('should change nothing for a delivery already applied', async function () {
      delivers({ status: 'waiting', station: 'review' });
      model.saveDelivery.mockResolvedValue(false);

      await orchestrator.mergedOnGitHub(context, merged);

      expect(model.saveDelivery).toHaveBeenCalledExactlyOnceWith('github', merged.delivery_id);
      expect(model.getPullRequest).not.toHaveBeenCalled();
      expect(model.setMerged).not.toHaveBeenCalled();
    });
  });

  describe('When a pod sends the events of its run', function () {
    const NOW: number = Date.parse('2026-12-28T14:02:20.000Z');
    const GRACE: number = 300_000;
    let runId: string;
    let event: RunEvent;

    function send(): Promise<void> {
      return orchestrator.saveRunEvents(requestFor(randomUUID(), runId), { events: [event] });
    }

    beforeEach(function () {
      vi.useFakeTimers({ now: NOW });
      runId = randomUUID();
      event = { seq: 1, time: '2026-12-28T14:02:10.000Z', type: 'tool', text: 'read README.md' };
    });

    afterEach(function () {
      vi.useRealTimers();
    });

    it('should mark the run before it saves the first event, so none exists without the mark', async function () {
      model.getRunLog.mockResolvedValue({ finished: null, has_events: false });

      await send();

      expect(model.markHasEvents).toHaveBeenCalledExactlyOnceWith(runId);
      expect(model.insertRunEvents).toHaveBeenCalledExactlyOnceWith([
        { run_id: runId, seq: 1, type: 'tool', text: 'read README.md', created: NOW - 10_000 },
      ]);
      expect(model.markHasEvents.mock.invocationCallOrder[0]).toBeLessThan(
        model.insertRunEvents.mock.invocationCallOrder[0],
      );
      expect(model.transaction).not.toHaveBeenCalled();
    });

    it('should mark a run once', async function () {
      model.getRunLog.mockResolvedValue({ finished: null, has_events: true });

      await send();

      expect(model.markHasEvents).not.toHaveBeenCalled();
      expect(model.insertRunEvents).toHaveBeenCalledTimes(1);
    });

    it("should save a time ahead of forge's clock as now", async function () {
      model.getRunLog.mockResolvedValue({ finished: null, has_events: true });
      event = { ...event, time: '2027-12-28T14:02:10.000Z' };

      await send();

      expect(model.insertRunEvents).toHaveBeenCalledExactlyOnceWith([
        expect.objectContaining({ created: NOW }),
      ]);
    });

    it('should take events until 5 minutes after the run ended, and none after', async function () {
      model.getRunLog.mockResolvedValue({ finished: NOW - GRACE, has_events: true });

      await send();

      model.getRunLog.mockResolvedValue({ finished: NOW - GRACE - 1, has_events: true });

      await expect(send()).rejects.toEqual(
        new ConflictError(`Run '${runId}' ended too long ago to take events`),
      );

      expect(model.insertRunEvents).toHaveBeenCalledTimes(1);
    });
  });

  describe('When sweeping the events of runs', function () {
    const NOW: number = Date.parse('2026-12-28T14:02:20.000Z');
    const WEEK: number = 604_800_000;

    beforeEach(function () {
      vi.useFakeTimers({ now: NOW });
      model.listOverdueRuns.mockResolvedValue([]);
    });

    afterEach(function () {
      vi.useRealTimers();
    });

    it('should delete those older than RUN_EVENTS_TTL_DAYS, after the overdue runs and the merges', async function () {
      await orchestrator.sweep();

      const [deleted]: number[] = model.deleteRunEvents.mock.invocationCallOrder;

      expect(model.deleteRunEvents).toHaveBeenCalledExactlyOnceWith(NOW - WEEK);
      expect(model.listOverdueRuns.mock.invocationCallOrder[0]).toBeLessThan(deleted);
      expect(model.listMergePending.mock.invocationCallOrder[0]).toBeLessThan(deleted);
    });
  });

  describe('When sweeping tickets left waiting for their merge', function () {
    const NOW: number = 10_000_000;
    const CUTOFF: number = NOW - MERGE_TIMEOUT;

    // NOTE: an R0 ticket whose review succeeded, merge-pending since `modified`, as the sweep lists it
    function pending(overrides: Partial<PipelineTicket> = {}): PipelineTicket {
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'review',
        risk: { level: 'R0' },
        runs: [buildRun({ station: 'review', status: 'succeeded' })],
        modified: new Date(CUTOFF - 1_000).toISOString(),
        ...overrides,
      });

      model.listMergePending.mockResolvedValue([ticket.id]);
      model.getByIdForUpdate.mockResolvedValue(ticket);

      return ticket;
    }

    beforeEach(function () {
      vi.useFakeTimers({ now: NOW });
      model.listOverdueRuns.mockResolvedValue([]);
    });

    afterEach(function () {
      vi.useRealTimers();
    });

    it('should claim the ticket under SKIP LOCKED, bump its modified, then merge it after the commit', async function () {
      const ticket: PipelineTicket = pending();

      await orchestrator.sweep();

      expect(model.listMergePending).toHaveBeenCalledWith(CUTOFF);
      expect(model.getByIdForUpdate).toHaveBeenNthCalledWith(1, ticket.id, true);
      expect(model.touch).toHaveBeenCalledExactlyOnceWith(ticket.id);
      expect(model.touch.mock.invocationCallOrder[0]).toBeLessThan(
        pullRequests.merge.mock.invocationCallOrder[0],
      );
      expect(pullRequests.merge).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ticket_id: ticket.id }),
        ticket.id,
      );
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'done', station: 'deploy', risk: 'R0' },
        expect.any(Array),
        expect.any(Number),
      );
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ ticket_id: ticket.id }),
        'Merging again a ticket left waiting for its merge',
      );
    });

    it.each([
      { name: 'another transaction holds', locked: undefined },
      {
        name: 'moved since it was listed',
        locked: { status: 'waiting' },
      },
      {
        name: 'that has an open run again',
        locked: { runs: [buildRun({ station: 'review', status: 'requested' })] },
      },
      {
        name: 'another replica claimed since it was listed',
        locked: { modified: new Date(NOW - 1_000).toISOString() },
      },
    ] as const)('should skip a ticket $name', async function ({ locked }) {
      const ticket: PipelineTicket = pending();

      model.getByIdForUpdate.mockResolvedValue(locked && { ...ticket, ...locked });

      await orchestrator.sweep();

      expect(model.touch).not.toHaveBeenCalled();
      expect(pullRequests.merge).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should not list merge-pending tickets once the orchestrator is closing', async function () {
      pending();

      await orchestrator.close();
      await orchestrator.sweep();

      expect(model.listMergePending).not.toHaveBeenCalled();
    });

    it('should merge a ticket once when two replicas sweep it', async function () {
      const ticket: PipelineTicket = pending();
      const replica: TicketsOrchestrator = wire();
      let claimed: PipelineTicket = ticket;

      model.getByIdForUpdate.mockImplementation(async () => claimed);
      model.touch.mockImplementation(async () => {
        claimed = { ...ticket, modified: new Date(Date.now()).toISOString() };
      });
      // NOTE: the merge is cut short, so the ticket is still merge-pending when the replica sweeps
      pullRequests.merge.mockRejectedValue(new Error('connection lost'));

      await orchestrator.sweep();
      await replica.sweep();

      expect(model.touch).toHaveBeenCalledTimes(1);
      expect(pullRequests.merge).toHaveBeenCalledTimes(1);
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should go on to the next ticket when one fails, and log it', async function () {
      const first: string = randomUUID();
      const ticket: PipelineTicket = pending();
      const err: Error = new Error('lock timeout');

      model.listMergePending.mockResolvedValue([first, ticket.id]);
      model.getByIdForUpdate.mockRejectedValueOnce(err).mockResolvedValue(ticket);

      await orchestrator.sweep();

      expect(pullRequests.merge).toHaveBeenCalledExactlyOnceWith(expect.any(Object), ticket.id);
      expect(logger.error).toHaveBeenCalledWith(
        { err, context: expect.objectContaining({ ticket_id: first }) },
        'Failed to merge again a ticket left waiting for its merge',
      );
    });
  });

  describe('When sweeping tickets that wait for their checks', function () {
    const NOW: number = 10_000_000;
    const passed: PullRequestChecks = {
      sha: 'abc',
      state: 'OPEN',
      draft: false,
      status: 'passed',
      failed: [],
    };
    const failed: PullRequestChecks = {
      sha: 'abc',
      state: 'OPEN',
      draft: false,
      status: 'failed',
      failed: [{ name: 'CI / lint', url: 'https://github.com/checks/lint' }],
    };
    const pending: PullRequestChecks = {
      sha: 'abc',
      state: 'OPEN',
      draft: false,
      status: 'pending',
      failed: [],
    };
    const none: PullRequestChecks = {
      sha: 'abc',
      state: 'OPEN',
      draft: false,
      status: 'none',
      failed: [],
    };
    const forge: PullRequestRow = buildPullRequest({ number: 7 });
    const agent: PullRequestRow = buildPullRequest({ number: 3 });

    // NOTE: an R0 ticket whose build succeeded a moment ago, as the sweep lists it
    function waits(overrides: Partial<PipelineTicket> = {}, finished: number = NOW - 200_000) {
      const build: Run = buildRun({ station: 'build', status: 'succeeded', finished });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'build',
        risk: { level: 'R0' },
        runs: [build],
        ...overrides,
      });

      model.listChecksPending.mockResolvedValue([ticket.id]);
      model.getById.mockResolvedValue(buildTicket({ id: ticket.id, runs: [toRecord(build)] }));
      model.getByIdForUpdate.mockResolvedValue(ticket);
      model.listPullRequests.mockResolvedValue([forge, agent]);

      return ticket;
    }

    function movedTo(): TicketState | undefined {
      const call: unknown[] | undefined = model.updateState.mock.calls[0];

      return call?.[1] as TicketState | undefined;
    }

    beforeEach(function () {
      vi.useFakeTimers({ now: NOW });
    });

    afterEach(function () {
      vi.useRealTimers();
    });

    it.each([
      { name: 'passed', second: passed },
      { name: 'passed, and one has none', second: none },
    ])('should request the review once every one $name', async function ({ second }) {
      const ticket: PipelineTicket = waits();

      github.getChecks.mockResolvedValueOnce(passed).mockResolvedValueOnce(second);

      await orchestrator.sweepChecks();

      expect(model.listChecksPending).toHaveBeenCalledWith(NOW - CHECKS_GRACE);
      expect(model.setChecks.mock.calls).toEqual([
        [forge.id, passed],
        [agent.id, second],
      ]);
      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'review',
        1,
        undefined,
      );
      expect(publishStationRequested).toHaveBeenCalledTimes(1);
    });

    describe('and one is still a draft', function () {
      const remote = {
        number: 7,
        node_id: 'PR_7',
        state: 'open',
        draft: true,
        merged: false,
        user: { login: 'forge[bot]' },
        head: { repo: { full_name: 'grey-mother/forge' } },
        base: { repo: { full_name: 'grey-mother/forge' } },
      };

      beforeEach(function () {
        github.getBotLogin.mockResolvedValue('forge[bot]');
        github.getChecks
          .mockResolvedValue(passed)
          .mockResolvedValueOnce({ ...passed, draft: true });
      });

      it('should mark it ready, and read the checks only at the next sweep', async function () {
        const ticket: PipelineTicket = waits();

        github.getPullRequest.mockResolvedValue(remote);

        await orchestrator.sweepChecks();

        expect(github.markReadyForReview).toHaveBeenCalledExactlyOnceWith('PR_7');
        expect(model.setChecks).not.toHaveBeenCalled();
        expect(model.createRun).not.toHaveBeenCalled();

        await orchestrator.sweepChecks();

        expect(github.markReadyForReview).toHaveBeenCalledOnce();
        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          ticket.key,
          'review',
          1,
          undefined,
        );
      });

      it("should leave a person's draft as it is", async function () {
        waits();
        github.getPullRequest.mockResolvedValue({ ...remote, user: { login: 'octocat' } });

        await orchestrator.sweepChecks();

        expect(github.markReadyForReview).not.toHaveBeenCalled();
        expect(model.setChecks).toHaveBeenCalledTimes(2);
      });

      it('should keep waiting when it cannot be marked ready', async function () {
        waits();
        github.getPullRequest.mockResolvedValue(remote);
        github.markReadyForReview.mockRejectedValue(new Error('Server Error'));

        await orchestrator.sweepChecks();

        expect(model.createRun).not.toHaveBeenCalled();
        expect(model.updateState).not.toHaveBeenCalled();
      });
    });

    describe('and the build saved screenshots', function () {
      // NOTE: an artifact as the ticket lists it, saved this long after 1970
      function saved(created: number, input: Partial<CreateArtifactInput> = {}): ArtifactSummary {
        const artifact: Artifact = buildArtifact(buildImageInput(input));
        const summary: ArtifactSummary = {
          ...buildArtifactSummary(artifact),
          created: new Date(created).toISOString(),
        };

        return summary;
      }

      function decidedAt(decided: number, status: GateStatus): Gate {
        const gate: Gate = buildGate({
          kind: 'ui_check',
          status,
          decided: new Date(decided).toISOString(),
        });

        return gate;
      }

      const screenshot: ArtifactSummary = saved(1_000);

      beforeEach(function () {
        github.getChecks.mockResolvedValue(passed);
        model.listArtifacts.mockResolvedValue([screenshot]);
      });

      it.each<{ name: string; risk?: Risk; gates: Gate[]; artifacts: ArtifactSummary[] }>([
        { name: 'on R1', risk: { level: 'R1' }, gates: [], artifacts: [screenshot] },
        { name: 'on R2', risk: { level: 'R2' }, gates: [], artifacts: [screenshot] },
        { name: 'on R3', risk: { level: 'R3' }, gates: [], artifacts: [screenshot] },
        { name: 'on no risk', risk: undefined, gates: [], artifacts: [screenshot] },
        {
          name: 'after changes were requested, with no new screenshot',
          risk: { level: 'R1' },
          gates: [decidedAt(2_000, 'changes_requested')],
          artifacts: [screenshot],
        },
        {
          name: 'after changes were requested, with a new screenshot',
          risk: { level: 'R1' },
          gates: [decidedAt(2_000, 'changes_requested')],
          artifacts: [screenshot, saved(3_000)],
        },
        {
          name: 'after an approval, with a screenshot saved since',
          risk: { level: 'R1' },
          gates: [decidedAt(2_000, 'approved')],
          artifacts: [screenshot, saved(3_000)],
        },
        {
          name: 'after changes were requested since the last approval',
          risk: { level: 'R1' },
          gates: [decidedAt(2_000, 'approved'), decidedAt(3_000, 'changes_requested')],
          artifacts: [screenshot],
        },
      ])(
        'should wait at ui_check, with no review, $name',
        async function ({ risk, gates, artifacts }) {
          const ticket: PipelineTicket = waits({ risk });

          model.listArtifacts.mockResolvedValue(artifacts);
          model.listGates.mockResolvedValue(gates);

          await orchestrator.sweepChecks();

          expect(model.listGates).toHaveBeenCalledWith(ticket.id, 'ui_check');
          expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'ui_check');
          expect(model.createRun).not.toHaveBeenCalled();
          expect(publishStationRequested).not.toHaveBeenCalled();
          expect(movedTo()).toMatchObject({ status: 'waiting', station: 'build' });
          expect(movedTo()).not.toHaveProperty('needsUiCheck');
        },
      );

      it.each<{
        name: string;
        overrides?: Partial<PipelineTicket>;
        gates?: Gate[];
        artifacts?: ArtifactSummary[];
      }>([
        { name: 'on R0', overrides: { risk: { level: 'R0' } } },
        { name: 'with no artifacts', artifacts: [] },
        {
          name: 'with only an image without its screen',
          artifacts: [saved(1_000, { image: undefined })],
        },
        {
          name: "when the ticket's own copy has no such gate",
          overrides: {
            copy: buildPipeline({
              risks: { ...buildPipeline().risks, R1: { gates: ['code_review'] } },
            }),
          },
        },
        {
          name: 'after an approval, with no screenshot since',
          gates: [decidedAt(2_000, 'approved')],
        },
        {
          name: 'after an approval in the same millisecond as the last screenshot',
          gates: [decidedAt(2_000, 'approved')],
          artifacts: [saved(2_000)],
        },
      ])(
        'should request the review $name',
        async function ({ overrides, gates = [], artifacts = [screenshot] }) {
          const ticket: PipelineTicket = waits({ risk: { level: 'R1' }, ...overrides });

          model.listArtifacts.mockResolvedValue(artifacts);
          model.listGates.mockResolvedValue(gates);

          await orchestrator.sweepChecks();

          expect(model.createGate).not.toHaveBeenCalled();
          expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
            ticket.id,
            ticket.key,
            'review',
            1,
            undefined,
          );
        },
      );

      it("should start the count of the build's own rounds again", async function () {
        const ticket: PipelineTicket = waits({ risk: { level: 'R1' }, checks_rounds: 2 });

        await orchestrator.sweepChecks();

        expect(model.setChecksRounds).toHaveBeenCalledExactlyOnceWith(ticket.id, 0);
      });

      it('should fix failed checks after three rounds of a person', async function () {
        const builds: Run[] = [1, 2, 3, 4].map((attempt) =>
          buildRun({ station: 'build', status: 'succeeded', attempt, finished: NOW - 200_000 }),
        );

        const ticket: PipelineTicket = waits({ risk: { level: 'R1' }, runs: builds });

        model.getById.mockResolvedValue(buildTicket({ id: ticket.id, runs: builds.map(toRecord) }));
        model.listGates.mockResolvedValue(
          [2_000, 3_000, 4_000].map((decided) => decidedAt(decided, 'changes_requested')),
        );
        github.getChecks.mockResolvedValue(failed);

        await orchestrator.sweepChecks();

        expect(model.createGate).not.toHaveBeenCalled();
        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          ticket.key,
          'build',
          5,
          undefined,
        );
        expect(model.setChecksRounds).toHaveBeenCalledExactlyOnceWith(ticket.id, 1);
      });

      it('should retry a build that failed after three rounds of a person', async function () {
        const rounds: Run[] = [1, 2, 3].map((attempt) =>
          buildRun({ station: 'build', status: 'succeeded', attempt }),
        );

        const run: Run = buildRun({ station: 'build', status: 'running', attempt: 4 });
        const ticket: PipelineTicket = buildPipelineTicket({
          station: 'build',
          risk: { level: 'R1' },
          runs: [...rounds, run],
        });

        reads(ticket);

        await report(ticket, run, { status: 'failed', error: 'The agent stopped' });

        expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
          ticket.id,
          ticket.key,
          'build',
          5,
          undefined,
        );
      });

      it('should open one gate when two sweeps read it at once', async function () {
        const ticket: PipelineTicket = waits({ risk: { level: 'R1' } });
        const moved: PipelineTicket = {
          ...ticket,
          status: 'waiting',
          gate: { id: randomUUID(), kind: 'ui_check', created: screenshot.created },
        };

        // NOTE: the lock gives the second sweep the ticket as the first left it
        model.getByIdForUpdate.mockResolvedValueOnce(ticket).mockResolvedValue(moved);

        await Promise.all([orchestrator.sweepChecks(), wire().sweepChecks()]);

        expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'ui_check');
        expect(model.createRun).not.toHaveBeenCalled();
      });
    });

    it('should request a fix run and count its round when one failed', async function () {
      const ticket: PipelineTicket = waits({ checks_rounds: 1 });

      github.getChecks.mockResolvedValueOnce(passed).mockResolvedValueOnce(failed);

      await orchestrator.sweepChecks();

      expect(model.createRun).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        ticket.key,
        'build',
        2,
        undefined,
      );
      expect(model.setChecksRounds).toHaveBeenCalledExactlyOnceWith(ticket.id, 2);
      expect(movedTo()).toMatchObject({ status: 'in_progress', station: 'build' });
    });

    it('should open code_review, and start the count again, once the rounds are used up', async function () {
      const ticket: PipelineTicket = waits({ checks_rounds: 2 });

      github.getChecks.mockResolvedValue(failed);

      await orchestrator.sweepChecks();

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
      expect(model.setChecksRounds).toHaveBeenCalledExactlyOnceWith(ticket.id, 0);
      expect(movedTo()).toMatchObject({ status: 'waiting', station: 'review' });
    });

    it('should open code_review, not a fix run, when a person closed one meanwhile', async function () {
      const ticket: PipelineTicket = waits();

      github.getChecks
        .mockResolvedValueOnce(passed)
        .mockResolvedValueOnce({ ...failed, state: 'CLOSED' });

      await orchestrator.sweepChecks();

      expect(model.createRun).not.toHaveBeenCalled();
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
    });

    it('should record one a person merged with no hook, and open code_review', async function () {
      const ticket: PipelineTicket = waits();

      github.getChecks
        .mockResolvedValueOnce({ ...passed, state: 'MERGED' })
        .mockResolvedValueOnce(passed);

      await orchestrator.sweepChecks();

      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(forge.id);
      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
    });

    it('should leave one merged by hand meanwhile to the next sweep, with no gate', async function () {
      waits();

      github.getChecks.mockResolvedValueOnce({ ...failed, state: 'MERGED' });
      github.getPullRequest.mockResolvedValueOnce({
        merged: true,
        merged_at: new Date().toISOString(),
        merged_by: { login: 'octocat' },
        user: { login: 'forge[bot]' },
      });

      await orchestrator.sweepChecks();

      expect(model.createGate).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should open code_review when one had merged before the build was requested', async function () {
      const { id }: PipelineTicket = waits();

      github.getChecks
        .mockResolvedValueOnce({ ...failed, state: 'MERGED' })
        .mockResolvedValueOnce(passed);
      github.getPullRequest.mockResolvedValueOnce({
        merged: true,
        merged_at: new Date(0).toISOString(),
        merged_by: { login: 'octocat' },
        user: { login: 'forge[bot]' },
      });

      await orchestrator.sweepChecks();

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(id, 'code_review');
    });

    it('should wait for all of them, though one failed already', async function () {
      waits();
      github.getChecks.mockResolvedValueOnce(failed).mockResolvedValueOnce(pending);

      await orchestrator.sweepChecks();

      expect(model.setChecks).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should keep waiting while GitHub cannot be read', async function () {
      waits();
      github.getChecks.mockRejectedValue(new Error('Bad gateway'));

      await orchestrator.sweepChecks();

      expect(model.updateState).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Bad gateway' }),
        'Failed to read the checks',
      );
    });

    it.each([
      { name: 'did not finish', read: async (): Promise<PullRequestChecks> => pending },
      { name: 'could not be read', read: () => Promise.reject(new Error('Bad gateway')) },
    ])('should open code_review when they $name in CHECKS_TIMEOUT', async function ({ read }) {
      const ticket: PipelineTicket = waits({}, NOW - CHECKS_TIMEOUT - 1);

      github.getChecks.mockImplementation(read);

      await orchestrator.sweepChecks();

      expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'code_review');
    });

    it.each<{ name: string; locked?: Partial<PipelineTicket> }>([
      { name: 'that another transaction holds' },
      { name: 'cancelled while GitHub was read', locked: { status: 'cancelled' } },
      {
        name: 'merged by hand while GitHub was read',
        locked: { status: 'done', station: 'deploy' },
      },
      { name: 'another replica moved on', locked: { station: 'review' } },
      {
        name: 'with a newer build',
        locked: { runs: [buildRun({ station: 'build', status: 'succeeded' })] },
      },
    ])('should leave alone a ticket $name', async function ({ locked }) {
      const ticket: PipelineTicket = waits();

      github.getChecks.mockResolvedValue(passed);
      model.getByIdForUpdate.mockResolvedValue(locked && { ...ticket, ...locked });

      await orchestrator.sweepChecks();

      expect(model.setChecks).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
    });
  });

  describe('When sweeping for pull requests merged by hand', function () {
    const remote = {
      merged: true,
      merged_at: new Date().toISOString(),
      merged_by: { login: 'octocat' },
      user: { login: 'forge[bot]' },
    };

    const gate: OpenGate = {
      id: randomUUID(),
      kind: 'code_review',
      created: new Date().toISOString(),
    };

    let ticket: PipelineTicket;
    let forge: PullRequestRow;
    let agent: PullRequestRow;

    beforeEach(function () {
      ticket = buildPipelineTicket({ status: 'waiting', station: 'review', gate });
      forge = buildPullRequest({ ticket_id: ticket.id, number: 7 });
      agent = buildPullRequest({ ticket_id: ticket.id, number: 3 });

      const pulls: PullRequestRow[] = [forge, agent];

      model.listMergeable.mockResolvedValue([ticket.id]);
      model.getByIdForUpdate.mockResolvedValue(ticket);
      model.listPullRequests.mockImplementation(async () => pulls.map((pull) => ({ ...pull })));
      model.getPullRequest.mockImplementation(async (_repository: string, number: number) =>
        pulls.find((pull) => pull.number === number),
      );
      model.setMerged.mockImplementation(async (id: string) => {
        pulls.filter((pull) => pull.id === id).forEach((pull) => (pull.merged = 1));
      });
      model.decideGate.mockResolvedValue(buildGate({ ticket_id: ticket.id, status: 'approved' }));
    });

    afterEach(function () {
      model.listPullRequests.mockReset();
      model.getPullRequest.mockReset();
      model.setMerged.mockReset();
    });

    it('should finish the ticket and close its gate as github:<login> once every one is merged', async function () {
      github.getPullRequest.mockResolvedValue(remote);

      await orchestrator.sweepMerged();

      expect(model.setMerged.mock.calls).toEqual([[forge.id], [agent.id]]);
      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
        gate.id,
        { status: 'approved' },
        'github:octocat',
      );
      expect(model.updateState).toHaveBeenCalledExactlyOnceWith(
        ticket.id,
        { status: 'done', station: 'deploy' },
        [],
        expect.any(Number),
      );
      // NOTE: a delivery is the hook's; the sweep has none
      expect(model.saveDelivery).not.toHaveBeenCalled();
    });

    it.each<{ name: string; change: object }>([
      {
        name: 'merged before the build was requested',
        change: { merged_at: '1970-01-01T00:00:00Z' },
      },
      { name: 'was not opened by the App', change: { user: { login: 'octocat' } } },
    ])('should not finish the ticket by one that $name', async function ({ change }) {
      github.getPullRequest.mockResolvedValue({ ...remote, ...change });

      await orchestrator.sweepMerged();

      expect(model.setMerged).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should record one that merged and keep the ticket waiting for the other', async function () {
      github.getPullRequest
        .mockResolvedValueOnce(remote)
        .mockResolvedValueOnce({ merged: false, merged_by: null });

      await orchestrator.sweepMerged();

      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(forge.id);
      expect(model.decideGate).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should change nothing when GitHub cannot be read, and log it', async function () {
      github.getPullRequest.mockRejectedValue(new Error('Bad gateway'));

      await orchestrator.sweepMerged();

      expect(model.setMerged).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Bad gateway' }),
        'Failed to read whether a pull request merged',
      );
    });

    it('should leave alone a ticket the hook finished while GitHub was read', async function () {
      github.getPullRequest.mockResolvedValue(remote);
      model.getByIdForUpdate.mockResolvedValue({ ...ticket, status: 'done', station: 'deploy' });

      await orchestrator.sweepMerged();

      expect(model.setMerged).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
    });

    it('should go on to the next ticket when one fails, and log it', async function () {
      const err: Error = new Error('connection lost');

      model.listMergeable.mockResolvedValue([randomUUID(), ticket.id]);
      model.listPullRequests.mockRejectedValueOnce(err);
      github.getPullRequest.mockResolvedValue(remote);

      await orchestrator.sweepMerged();

      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ err }),
        "Failed to record a ticket's merged pull requests",
      );
      expect(model.updateState).toHaveBeenCalledOnce();
    });
  });

  describe('When sweeping for reviews on GitHub', function () {
    const OPENED: number = 10_000_000;
    // NOTE: when the gate before this one was decided, for the cases that have one
    const ANSWERED: number = OPENED - 60_000;
    const created: string = new Date(OPENED).toISOString();
    const approval: PullRequestReview = {
      state: 'APPROVED',
      login: 'octocat',
      submitted: OPENED + 1_000,
      current: true,
      comment: '',
    };
    const request: PullRequestReview = {
      ...approval,
      state: 'CHANGES_REQUESTED',
      login: 'hubot',
      comment: 'Rename it',
    };

    const checks: PullRequestChecks = {
      sha: 'abc',
      state: 'OPEN',
      draft: false,
      status: 'passed',
      failed: [],
    };

    let ticket: PipelineTicket;
    let gate: Gate;
    let forge: PullRequestRow;
    let agent: PullRequestRow;

    function reviewed(
      reviews: PullRequestReview[],
      state: PullRequestReviews['state'] = 'OPEN',
    ): PullRequestReviews {
      return { sha: 'abc', state, base: 'main', mergeable: 'MERGEABLE', reviews };
    }

    // NOTE: what names each pull request, as an approval of them is saved
    function toKeys(...pulls: PullRequestRow[]): PullRequestKey[] {
      const keys: PullRequestKey[] = pulls.map(({ repository, number }) => ({
        repository,
        number,
      }));

      return keys;
    }

    function answers(
      status: GateStatus,
      decided_by: string,
      pull_requests?: PullRequestKey[],
    ): void {
      const decided: string = new Date(ANSWERED).toISOString();
      const before: Gate = buildGate({
        kind: 'code_review',
        status,
        decided,
        decided_by,
        pull_requests,
      });

      model.listGates.mockImplementation(
        async (_ticketId: string, _kind: string, listed: GateStatus) =>
          listed === status ? [before] : [],
      );
    }

    beforeEach(function () {
      const id: string = randomUUID();

      ticket = buildPipelineTicket({
        status: 'waiting',
        station: 'review',
        gate: { id, kind: 'code_review', created },
      });
      gate = buildGate({ id, ticket_id: ticket.id, kind: 'code_review', created });
      forge = buildPullRequest({ ticket_id: ticket.id, number: 7 });
      agent = buildPullRequest({ ticket_id: ticket.id, number: 3 });

      model.listOpenCodeReviews.mockResolvedValue([gate]);
      github.getChecks.mockResolvedValue(checks);
      model.getByIdForUpdate.mockResolvedValue(ticket);
      model.listPullRequests.mockResolvedValue([forge, agent]);
      model.decideGate.mockResolvedValue(gate);
    });

    function changesNothing(): void {
      expect(model.decideGate).not.toHaveBeenCalled();
      expect(model.setApproved).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
      expect(pullRequests.merge).not.toHaveBeenCalled();
    }

    it('should approve the gate as the last reviewer, pin the commits and merge once every one is approved', async function () {
      const later: PullRequestReview = { ...approval, login: 'hubot', submitted: OPENED + 2_000 };

      github.getReviews
        .mockResolvedValueOnce(reviewed([later]))
        .mockResolvedValueOnce({ ...reviewed([approval]), sha: 'def' });

      await orchestrator.sweepReviews();

      expect(model.setApproved.mock.calls).toEqual([
        [forge.id, 'abc'],
        [agent.id, 'def'],
      ]);
      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
        gate.id,
        {
          status: 'approved',
          pull_requests: toKeys(forge, agent),
        },
        'github:hubot',
      );
      expect(pullRequests.merge).toHaveBeenCalledOnce();
    });

    it('should request a fix run with the comments when one asks for changes, though the other is approved', async function () {
      github.getReviews
        .mockResolvedValueOnce(reviewed([approval]))
        .mockResolvedValueOnce(reviewed([request]));

      await orchestrator.sweepReviews();

      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
        gate.id,
        { status: 'changes_requested', comment: 'grey-mother/forge#3: Rename it' },
        'github:hubot',
      );
      expect(model.createRun.mock.calls[0]).toContain('build');
      expect(model.setApproved).not.toHaveBeenCalled();
      expect(pullRequests.merge).not.toHaveBeenCalled();
    });

    it('should cut the comments to what a gate takes', async function () {
      github.getReviews.mockResolvedValue(reviewed([{ ...request, comment: 'x'.repeat(20_000) }]));

      await orchestrator.sweepReviews();

      const { comment }: DecideGateInput = model.decideGate.mock.calls[0][1];

      expect(comment).toHaveLength(10_000);
      expect(comment).toMatch(/\n\(cut here: read the rest of the reviews on GitHub\)$/);
    });

    it('should drop a NUL from the comments, which Postgres refuses', async function () {
      github.getReviews.mockResolvedValue(reviewed([{ ...request, comment: 'a\u0000b' }]));

      await orchestrator.sweepReviews();

      expect(model.decideGate.mock.calls[0][1].comment).not.toContain('\u0000');
    });

    it('should keep an approval until the checks finish, then merge', async function () {
      github.getReviews.mockResolvedValue(reviewed([approval]));
      github.getChecks.mockResolvedValueOnce({ ...checks, status: 'pending' });

      await orchestrator.sweepReviews();

      changesNothing();

      await orchestrator.sweepReviews();

      expect(pullRequests.merge).toHaveBeenCalledOnce();
    });

    it('should count an approval of the second the gate opened in, as GitHub cuts the rest', async function () {
      github.getReviews.mockResolvedValue(reviewed([{ ...approval, submitted: OPENED - 999 }]));

      await orchestrator.sweepReviews();

      expect(pullRequests.merge).toHaveBeenCalledOnce();
    });

    it.each<{ name: string; second: PullRequestReviews }>([
      { name: 'is not reviewed', second: reviewed([]) },
      {
        name: 'was approved before the gate opened',
        second: reviewed([{ ...approval, submitted: OPENED - 2_000 }]),
      },
      {
        name: 'got a commit after its approval',
        second: reviewed([{ ...approval, current: false }]),
      },
      {
        name: 'has a request for changes to the same commit that a fix run got',
        second: reviewed([approval, { ...request, submitted: ANSWERED - 2_000 }]),
      },
      { name: 'is closed', second: reviewed([approval], 'CLOSED') },
      { name: 'was closed after changes were requested', second: reviewed([request], 'CLOSED') },
    ])('should keep waiting when one $name', async function ({ second }) {
      answers('changes_requested', 'github:hubot');
      github.getReviews.mockResolvedValueOnce(reviewed([approval])).mockResolvedValueOnce(second);

      await orchestrator.sweepReviews();

      changesNothing();
    });

    it('should approve past a request for changes to an older commit, which a fix run answered', async function () {
      const answered: PullRequestReview = {
        ...request,
        submitted: ANSWERED - 2_000,
        current: false,
      };

      answers('changes_requested', 'github:hubot');
      github.getReviews.mockResolvedValue(reviewed([answered, approval]));

      await orchestrator.sweepReviews();

      expect(pullRequests.merge).toHaveBeenCalledOnce();
    });

    it.each<{ name: string; answer?: [GateStatus, string] }>([
      { name: 'no gate was decided since' },
      {
        name: 'changes were asked for in forge since, which that fix run got alone',
        answer: ['changes_requested', randomUUID()],
      },
      {
        name: 'the merge approved on GitHub since was refused for it',
        answer: ['approved', 'github:octocat'],
      },
    ])(
      'should request a fix run for changes to an older commit from before the gate when $name',
      async function ({ answer }) {
        const early: PullRequestReview = {
          ...request,
          submitted: ANSWERED - 2_000,
          current: false,
        };

        if (answer) answers(...answer);

        github.getReviews.mockResolvedValue(reviewed([early, approval]));

        await orchestrator.sweepReviews();

        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          {
            status: 'changes_requested',
            comment: 'grey-mother/forge#7: Rename it\ngrey-mother/forge#3: Rename it',
          },
          'github:hubot',
        );
        expect(pullRequests.merge).not.toHaveBeenCalled();
      },
    );

    it('should keep waiting when one cannot be read, and log it', async function () {
      github.getReviews
        .mockResolvedValueOnce(reviewed([approval]))
        .mockRejectedValueOnce(new Error('Bad gateway'));

      await orchestrator.sweepReviews();

      changesNothing();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'Bad gateway' }),
        'Failed to read the reviews',
      );
    });

    it('should decide nothing when the ticket has no pull request left', async function () {
      model.listPullRequests.mockResolvedValue([]);

      await orchestrator.sweepReviews();

      changesNothing();
    });

    it.each<{ name: string; locked?: Partial<PipelineTicket> }>([
      { name: 'that another transaction holds' },
      { name: 'whose gate a person decided meanwhile', locked: { gate: undefined } },
    ])('should leave alone a ticket $name', async function ({ locked }) {
      github.getReviews.mockResolvedValue(reviewed([approval]));
      model.getByIdForUpdate.mockResolvedValue(locked && { ...ticket, ...locked });

      await orchestrator.sweepReviews();

      changesNothing();
    });

    it('should request a fix run for the changes an approval of the other did not answer', async function () {
      const early: PullRequestReview = { ...request, submitted: ANSWERED - 2_000 };

      answers('approved', randomUUID(), toKeys(forge));
      github.getReviews.mockResolvedValue(reviewed([early]));

      await orchestrator.sweepReviews();

      expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
        gate.id,
        { status: 'changes_requested', comment: 'grey-mother/forge#3: Rename it' },
        'github:hubot',
      );
    });

    it.each<{ name: string; toNamed: () => PullRequestKey[] | undefined }>([
      { name: 'named them all', toNamed: () => toKeys(forge, agent) },
      { name: 'was saved without a list', toNamed: () => undefined },
    ])(
      'should keep waiting when an approval in forge that $name answered the changes',
      async function ({ toNamed }) {
        const early: PullRequestReview = { ...request, submitted: ANSWERED - 2_000 };

        answers('approved', randomUUID(), toNamed());
        github.getReviews.mockResolvedValue(reviewed([early]));

        await orchestrator.sweepReviews();

        changesNothing();
      },
    );

    describe('and a person decides it in forge', function () {
      const gateId: string = randomUUID();

      it.each<{ name: string; input: DecideGateInput; toIds: () => string[] | undefined }>([
        {
          name: 'the chosen one for an approval of it',
          input: {
            status: 'approved',
            pull_requests: [{ repository: 'grey-mother/forge', number: 7 }],
          },
          toIds: () => [forge.id],
        },
        {
          name: 'every one for an approval of all',
          input: { status: 'approved' },
          toIds: () => [forge.id, agent.id],
        },
        {
          name: 'every one for a request for changes',
          input: { status: 'changes_requested' },
          toIds: () => undefined,
        },
        {
          name: 'every one for a rejection',
          input: { status: 'rejected' },
          toIds: () => undefined,
        },
      ])('should drop the approved commit of $name', async function ({ input, toIds }) {
        await orchestrator.decideGate(decisionFor(gate), input);

        expect(model.clearApproved).toHaveBeenCalledExactlyOnceWith(ticket.id, toIds());
      });

      it('should take a name in any letters, and one named twice once', async function () {
        const named: PullRequestKey = { repository: 'Grey-Mother/Forge', number: 7 };

        await orchestrator.decideGate(decisionFor(gate), {
          status: 'approved',
          pull_requests: [named, { ...named, repository: 'grey-mother/forge' }],
        });

        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          {
            status: 'approved',
            pull_requests: [{ repository: 'grey-mother/forge', number: 7 }],
          },
          userId,
        );
      });

      it('should save only the ones left to merge for an approval that names none', async function () {
        model.listPullRequests.mockResolvedValue([{ ...forge, merged: Date.now() }, agent]);

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved' });

        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          {
            status: 'approved',
            pull_requests: toKeys(agent),
          },
          userId,
        );
      });

      it.each<{ name: string; toPulls: () => PullRequestRow[] }>([
        { name: 'has none', toPulls: () => [] },
        { name: 'has only merged ones', toPulls: () => [{ ...forge, merged: Date.now() }] },
      ])('should save no list when the ticket $name', async function ({ toPulls }) {
        model.listPullRequests.mockResolvedValue(toPulls());

        await orchestrator.decideGate(decisionFor(gate), { status: 'approved' });

        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          { status: 'approved' },
          userId,
        );
      });

      it.each<{ name: string; input: DecideGateInput; kind?: Gate['kind']; message: string }>([
        {
          name: 'one that is not of the ticket',
          input: {
            status: 'approved',
            pull_requests: [
              { repository: 'grey-mother/forge', number: 7 },
              { repository: 'grey-mother/forge', number: 99 },
            ],
          },
          message: 'grey-mother/forge#99 is not a pull request of this ticket',
        },
        {
          name: 'one merged already',
          input: {
            status: 'approved',
            pull_requests: [{ repository: 'grey-mother/forge', number: 3 }],
          },
          message: 'grey-mother/forge#3 is already merged',
        },
        {
          name: 'an empty list',
          input: { status: 'approved', pull_requests: [] },
          message:
            'Choose at least one pull request, or leave pull_requests out to approve all of them',
        },
        {
          name: 'a choice with a rejection',
          input: {
            status: 'rejected',
            pull_requests: [{ repository: 'grey-mother/forge', number: 7 }],
          },
          message: 'Pull requests can only be chosen with an approval',
        },
        {
          name: 'a choice at a budget gate',
          input: {
            status: 'approved',
            pull_requests: [{ repository: 'grey-mother/forge', number: 7 }],
          },
          kind: 'budget',
          message: `Gate '${gateId}' is a budget gate; pull requests can only be chosen at a code_review gate`,
        },
      ])('should refuse $name, and decide nothing', async function ({ input, kind, message }) {
        const decided: Gate = { ...gate, ...(kind && { id: gateId, kind }) };

        model.listPullRequests.mockResolvedValue([forge, { ...agent, merged: Date.now() }]);

        const deciding: Promise<Gate> = orchestrator.decideGate(decisionFor(decided), input);

        await expect(deciding).rejects.toThrow(new BadRequestError(message));
        expect(model.clearApproved).not.toHaveBeenCalled();
        changesNothing();
      });
    });

    describe('and one conflicts with its base branch', function () {
      const PLAIN: string = 'it conflicts with its base branch main';
      const SPENT: string = `${PLAIN}, which could not be fixed in 2 runs in a row: resolve it by hand, ask for changes, or approve to let forge try again`;
      const byForge: Partial<Gate> = { status: 'changes_requested', decided_by: 'forge' };
      const byPerson: Partial<Gate> = { status: 'changes_requested', decided_by: 'github:hubot' };

      let build: Run;
      let review: Run;
      let conflicting: PullRequestReviews;

      // NOTE: the ticket's code_review gates before the open one, oldest first
      function decidedBefore(...before: Partial<Gate>[]): void {
        const gates: Gate[] = [
          ...before.map((one) => buildGate({ kind: 'code_review', ...one })),
          gate,
        ];

        model.listGates.mockImplementation(
          async (_ticketId: string, _kind: string, status?: GateStatus) =>
            gates.filter((one) => status === undefined || one.status === status),
        );
      }

      function waitsForPerson(): void {
        expect(model.decideGate).not.toHaveBeenCalled();
        expect(model.createRun).not.toHaveBeenCalled();
        expect(pullRequests.merge).not.toHaveBeenCalled();
      }

      function startsFix(comment: string, decidedBy: string = 'forge'): void {
        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          { status: 'changes_requested', comment },
          decidedBy,
        );
        expect(model.createRun).toHaveBeenCalledOnce();
        expect(model.createRun.mock.calls[0]).toContain('build');
        expect(publishStationRequested).toHaveBeenCalledOnce();
        expect(pullRequests.merge).not.toHaveBeenCalled();
      }

      beforeEach(function () {
        env.CONFLICTS_MAX_ROUNDS = 2;
        build = buildRun({ station: 'build', status: 'succeeded' });
        review = buildRun({ station: 'review', status: 'succeeded' });
        ticket.runs = [build, review];
        conflicting = { ...reviewed([]), mergeable: 'CONFLICTING' };
        decidedBefore();
      });

      afterEach(function () {
        env.BUDGET_TICKET_CAP_USD = undefined;
      });

      it('should close the gate as forge and request one build run that names only that one', async function () {
        github.getReviews.mockResolvedValueOnce(reviewed([])).mockResolvedValueOnce(conflicting);

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#3 conflicts with its base branch main');
        expect(model.setConflict.mock.calls).toEqual([[agent.id, 'main']]);
        expect(model.clearConflict).not.toHaveBeenCalled();
      });

      it('should name each one that conflicts, with its own base branch', async function () {
        github.getReviews
          .mockResolvedValueOnce(conflicting)
          .mockResolvedValueOnce({ ...conflicting, base: 'develop' });

        await orchestrator.sweepReviews();

        startsFix(
          'Merge conflict: grey-mother/forge#7 conflicts with its base branch main\n' +
            'Merge conflict: grey-mother/forge#3 conflicts with its base branch develop',
        );
      });

      it('should start nothing while GitHub does not know yet, and ask again next sweep', async function () {
        github.getReviews.mockResolvedValue({ ...conflicting, mergeable: 'UNKNOWN' });

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).not.toHaveBeenCalled();
        expect(model.clearConflict).not.toHaveBeenCalled();

        github.getReviews.mockResolvedValueOnce(reviewed([])).mockResolvedValueOnce(conflicting);

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#3 conflicts with its base branch main');
      });

      it('should start nothing for one that can be merged but has no review and unfinished checks', async function () {
        github.getReviews.mockResolvedValue(reviewed([]));
        github.getChecks.mockResolvedValue({ ...checks, status: 'pending' });

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.transaction).not.toHaveBeenCalled();
      });

      it('should start nothing when the other is closed', async function () {
        github.getReviews
          .mockResolvedValueOnce(conflicting)
          .mockResolvedValueOnce(reviewed([], 'CLOSED'));

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).not.toHaveBeenCalled();
      });

      it('should start nothing when the other cannot be read', async function () {
        github.getReviews
          .mockResolvedValueOnce(conflicting)
          .mockRejectedValueOnce(new Error('Bad gateway'));

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).not.toHaveBeenCalled();
      });

      it('should fix the conflict before an approval of the commit that conflicts', async function () {
        github.getReviews
          .mockResolvedValueOnce({ ...conflicting, reviews: [approval] })
          .mockResolvedValueOnce(reviewed([approval]));

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#7 conflicts with its base branch main');
        expect(model.setApproved).not.toHaveBeenCalled();
      });

      it('should let an unanswered request for changes decide, and save the conflict for its run', async function () {
        github.getReviews
          .mockResolvedValueOnce({ ...conflicting, reviews: [request] })
          .mockResolvedValueOnce(reviewed([]));

        await orchestrator.sweepReviews();

        startsFix('grey-mother/forge#7: Rename it', 'github:hubot');
        expect(model.setConflict.mock.calls).toEqual([[forge.id, 'main']]);
      });

      it('should request one run when two replicas sweep at once', async function () {
        let isLocked: boolean = false;

        github.getReviews.mockResolvedValue(conflicting);
        // NOTE: as SKIP LOCKED: whoever comes second finds the ticket locked
        model.getByIdForUpdate.mockImplementation(async () => {
          if (isLocked) return undefined;

          isLocked = true;

          return ticket;
        });

        await Promise.all([orchestrator.sweepReviews(), wire().sweepReviews()]);

        expect(model.decideGate).toHaveBeenCalledOnce();
        expect(model.createRun).toHaveBeenCalledOnce();
        expect(publishStationRequested).toHaveBeenCalledOnce();
      });

      it('should leave out one that merged since GitHub was read', async function () {
        github.getReviews.mockResolvedValue(conflicting);
        model.listPullRequests
          .mockResolvedValueOnce([forge, agent])
          .mockResolvedValueOnce([{ ...forge, merged: OPENED }, agent]);

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#3 conflicts with its base branch main');
        expect(model.setConflict.mock.calls).toEqual([[agent.id, 'main']]);
      });

      it.each<{ name: string; locked?: Partial<PipelineTicket> }>([
        { name: 'that another transaction holds' },
        { name: 'whose gate a person decided meanwhile', locked: { gate: undefined } },
        {
          name: 'a merge on GitHub finished meanwhile',
          locked: { gate: undefined, status: 'done', station: 'deploy' },
        },
      ])('should start nothing for a ticket $name', async function ({ locked }) {
        github.getReviews.mockResolvedValue(conflicting);
        model.getByIdForUpdate.mockResolvedValue(locked && { ...ticket, ...locked });

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).not.toHaveBeenCalled();
      });

      it.each<{ name: string; before: Partial<Gate>[] }>([
        { name: 'one run', before: [byPerson, byForge] },
        { name: 'two runs, once a person asked for changes', before: [byForge, byForge, byPerson] },
        {
          name: 'two runs, once a person approved',
          before: [byForge, byForge, { status: 'approved', decided_by: 'github:octocat' }],
        },
      ])('should still request a run after $name', async function ({ before }) {
        github.getReviews.mockResolvedValueOnce(conflicting).mockResolvedValueOnce(reviewed([]));
        decidedBefore(...before);

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#7 conflicts with its base branch main');
      });

      it('should leave the gate open after two runs in a row, say why, and write it once', async function () {
        github.getReviews.mockResolvedValueOnce(conflicting).mockResolvedValueOnce(reviewed([]));
        decidedBefore(byPerson, byForge, byForge);

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).toHaveBeenLastCalledWith(forge.id, 'main', SPENT);

        model.setConflict.mockClear();
        model.listPullRequests.mockResolvedValue([
          { ...forge, conflicts_with: 'main', merge_error: SPENT },
          agent,
        ]);
        github.getReviews.mockResolvedValueOnce(conflicting).mockResolvedValueOnce(reviewed([]));

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).not.toHaveBeenCalled();
      });

      it('should still take an approval on GitHub after the limit, whose merge then says it conflicts', async function () {
        github.getReviews.mockResolvedValue({ ...conflicting, reviews: [approval] });
        decidedBefore(byForge, byForge);

        await orchestrator.sweepReviews();

        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          { status: 'approved', pull_requests: toKeys(forge, agent) },
          'github:octocat',
        );
        expect(pullRequests.merge).toHaveBeenCalledOnce();
      });

      it('should only say that it conflicts when the runs are turned off', async function () {
        env.CONFLICTS_MAX_ROUNDS = 0;
        github.getReviews.mockResolvedValue(conflicting);

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).toHaveBeenLastCalledWith(agent.id, 'main', PLAIN);
      });

      it("should only say that it conflicts when the ticket's own copy has no wording", async function () {
        github.getReviews.mockResolvedValue(conflicting);
        ticket.copy = buildPipeline({
          tasks: { ...ticket.copy.tasks, build: { task: 'Build {key}' } },
        });

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).toHaveBeenLastCalledWith(agent.id, 'main', PLAIN);
      });

      it('should only say that it conflicts at a gate from before the review', async function () {
        github.getReviews.mockResolvedValue(conflicting);
        ticket.runs = [build];

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).toHaveBeenLastCalledWith(agent.id, 'main', PLAIN);
      });

      it('should request a run when a person approved such a gate and the merge was refused', async function () {
        github.getReviews.mockResolvedValueOnce(conflicting).mockResolvedValueOnce(reviewed([]));
        ticket.runs = [build];
        decidedBefore({ status: 'approved', decided_by: randomUUID() });

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#7 conflicts with its base branch main');
      });

      describe('and the last review has its verdicts stored', function () {
        const FIXED: string =
          'Merge conflict: grey-mother/forge#7 conflicts with its base branch main';

        // NOTE: the output of the ticket's last review run, one verdict for each pull request number
        function judged(verdicts: Record<number, string>): void {
          const reviews: Record<string, unknown>[] = Object.entries(verdicts).map(
            ([number, verdict]) => ({
              repository: 'Grey-Mother/forge',
              number: Number(number),
              verdict,
            }),
          );

          model.getRunOutcome.mockResolvedValue({ output: { result: { reviews } }, reason: null });
        }

        beforeEach(function () {
          github.getReviews.mockResolvedValueOnce(conflicting).mockResolvedValueOnce(reviewed([]));
        });

        it.each<{ name: string; verdicts: Record<number, string>; before: Partial<Gate>[] }>([
          {
            name: 'asked for changes',
            verdicts: { 7: 'request_changes', 3: 'approve' },
            before: [],
          },
          { name: 'could not judge one', verdicts: { 7: 'approve', 3: 'comment' }, before: [] },
          { name: 'left one out', verdicts: { 7: 'approve' }, before: [] },
          {
            name: 'asked for changes after a person did',
            verdicts: { 7: 'request_changes', 3: 'approve' },
            before: [{ status: 'approved' }, byPerson],
          },
        ])(
          'should only say that it conflicts when the review $name',
          async function ({ verdicts, before }) {
            judged(verdicts);
            decidedBefore(...before);

            await orchestrator.sweepReviews();

            waitsForPerson();
            expect(model.getRunOutcome).toHaveBeenCalledExactlyOnceWith(review.id);
            expect(model.setConflict).toHaveBeenLastCalledWith(forge.id, 'main', PLAIN);
          },
        );

        it('should request a run once a person approved what the review refused', async function () {
          judged({ 7: 'request_changes', 3: 'request_changes' });
          decidedBefore({ status: 'approved', decided_by: randomUUID() });

          await orchestrator.sweepReviews();

          startsFix(FIXED);
        });

        it('should request a run when the review approved', async function () {
          judged({ 7: 'approve', 3: 'approve' });

          await orchestrator.sweepReviews();

          startsFix(FIXED);
        });

        it('should request a run when the output of the review cannot be read', async function () {
          model.getRunOutcome.mockResolvedValue({ output: { result: 'none' }, reason: null });

          await orchestrator.sweepReviews();

          startsFix(FIXED);
        });

        it('should not read the review when no rounds are left', async function () {
          judged({ 7: 'request_changes', 3: 'approve' });
          decidedBefore(byForge, byForge);

          await orchestrator.sweepReviews();

          waitsForPerson();
          expect(model.getRunOutcome).not.toHaveBeenCalled();
        });
      });

      it('should hold the run at a budget gate when the ticket is over its cap', async function () {
        github.getReviews.mockResolvedValue(conflicting);
        model.getCost.mockResolvedValue(100);
        env.BUDGET_TICKET_CAP_USD = 25;

        await orchestrator.sweepReviews();

        expect(model.decideGate).toHaveBeenCalledOnce();
        expect(model.createGate).toHaveBeenCalledExactlyOnceWith(ticket.id, 'budget');
        expect(model.createRun).not.toHaveBeenCalled();
        // NOTE: still saved, so the run gets the conflict once the gate is approved
        expect(model.setConflict).toHaveBeenCalledWith(forge.id, 'main');
      });

      it('should request the run while the monthly limit holds it, with no budget gate', async function () {
        github.getReviews.mockResolvedValueOnce(conflicting).mockResolvedValueOnce(reviewed([]));
        budget.isHeld.mockResolvedValue(true);

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#7 conflicts with its base branch main');
        expect(model.createGate).not.toHaveBeenCalled();
      });

      it('should save the new base branch of one that conflicts with another now', async function () {
        github.getReviews
          .mockResolvedValueOnce({ ...conflicting, base: 'develop' })
          .mockResolvedValueOnce(reviewed([]));
        model.listPullRequests.mockResolvedValue([{ ...forge, conflicts_with: 'main' }, agent]);

        await orchestrator.sweepReviews();

        startsFix('Merge conflict: grey-mother/forge#7 conflicts with its base branch develop');
        expect(model.setConflict.mock.calls).toEqual([[forge.id, 'develop']]);
      });

      it('should start nothing when the only one that conflicts merged since', async function () {
        github.getReviews.mockResolvedValueOnce(conflicting).mockResolvedValueOnce(reviewed([]));
        model.listPullRequests
          .mockResolvedValueOnce([forge, agent])
          .mockResolvedValueOnce([{ ...forge, merged: OPENED }, agent]);

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.setConflict).not.toHaveBeenCalled();
      });

      it('should clear a conflict that is gone, then take the approval of the same sweep', async function () {
        github.getReviews.mockResolvedValue(reviewed([approval]));
        model.listPullRequests.mockResolvedValue([{ ...forge, conflicts_with: 'main' }, agent]);

        await orchestrator.sweepReviews();

        expect(model.clearConflict).toHaveBeenCalledExactlyOnceWith(forge.id, false);
        expect(model.decideGate).toHaveBeenCalledExactlyOnceWith(
          gate.id,
          { status: 'approved', pull_requests: toKeys(forge, agent) },
          'github:octocat',
        );
        expect(pullRequests.merge).toHaveBeenCalledOnce();
      });

      it('should clear the merge error of a refused merge whose conflict is gone before it was saved', async function () {
        github.getReviews.mockResolvedValue(reviewed([]));
        model.listPullRequests.mockResolvedValue([{ ...forge, merge_error: PLAIN }, agent]);

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.clearConflict).toHaveBeenCalledExactlyOnceWith(forge.id, true);
      });

      it.each<{ name: string; merge_error: string | null; clears: boolean }>([
        { name: 'and why no run started', merge_error: SPENT, clears: true },
        { name: 'but not another merge error', merge_error: 'Bad gateway', clears: false },
        { name: 'when it has no merge error', merge_error: null, clears: false },
      ])('should clear a conflict that is gone $name', async function ({ merge_error, clears }) {
        github.getReviews.mockResolvedValue(reviewed([]));
        model.listPullRequests.mockResolvedValue([
          { ...forge, conflicts_with: 'main', merge_error },
          agent,
        ]);

        await orchestrator.sweepReviews();

        waitsForPerson();
        expect(model.clearConflict).toHaveBeenCalledExactlyOnceWith(forge.id, clears);
      });
    });
  });

  describe('When sweeping runs that timed out', function () {
    const NOW: number = 10_000_000;
    const LATE: number = NOW - 2 * RUNNING_TIMEOUT;

    // NOTE: a run the sweep lists, as it reads it again under the ticket's lock
    function overdue(run: Run, station: Run['station'] = 'plan'): PipelineTicket {
      const ticket: PipelineTicket = buildPipelineTicket({ station, runs: [run] });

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

        expect(model.listOverdueRuns).toHaveBeenCalledWith({
          requested: NOW - REQUESTED_TIMEOUT,
          requestedOnPlan: NOW - REQUESTED_TIMEOUT,
          running: NOW - RUNNING_TIMEOUT,
          posting: NOW - Slack.POST_OVERDUE_MS,
        });
        expect(model.getByIdForUpdate).toHaveBeenCalledWith(ticket.id, true);
        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
          run.id,
          {
            status: 'failed',
            reason: 'timeout',
            finished: expect.any(Number),
          },
          expect.any(Number),
        );
        expect(logger.warn).toHaveBeenCalledWith(
          expect.objectContaining({ run_id: run.id }),
          'Failed a run that timed out',
        );
      },
    );

    describe('while the budget holds requested runs', function () {
      // NOTE: an overdue requested run and an overdue running run, both listed, as a replica could list them
      function listBoth(): Run[] {
        const requested: Run = buildRun({ status: 'requested', created: LATE, modified: LATE });
        const running: Run = buildRun({ status: 'running', created: LATE, modified: LATE });
        const ticket: PipelineTicket = buildPipelineTicket({ runs: [requested, running] });

        const listed: OverdueRun[] = [requested, running].map(({ id }) => ({
          id,
          ticket_id: ticket.id,
        }));

        model.listOverdueRuns.mockResolvedValue(listed);

        reads(ticket);

        return [requested, running];
      }

      it('should not list or fail an overdue requested run, and still fail an overdue running run', async function () {
        budget.isHeld.mockResolvedValue(true);

        const [, running]: Run[] = listBoth();

        await orchestrator.sweep();

        expect(budget.isHeld).toHaveBeenCalledExactlyOnceWith(NOW);
        expect(model.listOverdueRuns).toHaveBeenCalledExactlyOnceWith({
          requested: undefined,
          requestedOnPlan: NOW - REQUESTED_TIMEOUT,
          running: NOW - RUNNING_TIMEOUT,
          posting: NOW - Slack.POST_OVERDUE_MS,
        });
        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
          running.id,
          { status: 'failed', reason: 'timeout', finished: expect.any(Number) },
          expect.any(Number),
        );
      });

      it('should fail both once the budget no longer holds them', async function () {
        const [requested, running]: Run[] = listBoth();

        await orchestrator.sweep();

        expect(model.listOverdueRuns).toHaveBeenCalledExactlyOnceWith({
          requested: NOW - REQUESTED_TIMEOUT,
          requestedOnPlan: NOW - REQUESTED_TIMEOUT,
          running: NOW - RUNNING_TIMEOUT,
          posting: NOW - Slack.POST_OVERDUE_MS,
        });
        expect(model.updateRun.mock.calls.map(([id]) => id)).toEqual([requested.id, running.id]);
      });

      it('should log a budget it cannot read, hold requested runs, and still fail running runs and sweep merges', async function () {
        const err: Error = new Error('connection lost');

        budget.isHeld.mockRejectedValue(err);

        const [, running]: Run[] = listBoth();

        await orchestrator.sweep();

        expect(logger.error).toHaveBeenCalledExactlyOnceWith(
          { err: expect.objectContaining({ message: 'connection lost' }) },
          'Failed to read the budget; holding requested runs',
        );
        expect(model.listOverdueRuns).toHaveBeenCalledExactlyOnceWith({
          requested: undefined,
          requestedOnPlan: NOW - REQUESTED_TIMEOUT,
          running: NOW - RUNNING_TIMEOUT,
          posting: NOW - Slack.POST_OVERDUE_MS,
        });
        expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
          running.id,
          { status: 'failed', reason: 'timeout', finished: expect.any(Number) },
          expect.any(Number),
        );
        expect(model.listMergePending).toHaveBeenCalledExactlyOnceWith(NOW - MERGE_TIMEOUT);
      });
    });

    it('should skip a ticket another transaction holds, and log nothing', async function () {
      overdue(buildRun({ status: 'running', created: LATE, modified: LATE }));
      model.getByIdForUpdate.mockResolvedValue(undefined);

      await orchestrator.sweep();

      expect(model.updateRun).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should wait rather than fail the ticket when a second plan run times out', async function () {
      const first: Run = buildRun({ station: 'plan', status: 'failed', attempt: 1 });
      const second: Run = buildRun({
        station: 'plan',
        status: 'running',
        attempt: 2,
        created: LATE,
        modified: LATE,
      });
      const ticket: PipelineTicket = buildPipelineTicket({
        station: 'plan',
        runs: [first, second],
      });

      model.listOverdueRuns.mockResolvedValue([{ id: second.id, ticket_id: ticket.id }]);
      reads(ticket);

      await orchestrator.sweep();

      expect(model.updateState).toHaveBeenCalledWith(
        ticket.id,
        { status: 'waiting', station: 'plan' },
        expect.any(Array),
        expect.any(Number),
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
      const ticket: PipelineTicket = buildPipelineTicket({ runs: [runs[1]] });

      model.listOverdueRuns.mockResolvedValue(runs.map(({ id }) => ({ id, ticket_id: ticket.id })));
      model.getByIdForUpdate
        .mockRejectedValueOnce(new Error('lock timeout'))
        .mockResolvedValueOnce(ticket);

      await orchestrator.sweep();

      expect(model.updateRun).toHaveBeenCalledExactlyOnceWith(
        runs[1].id,
        {
          status: 'failed',
          reason: 'timeout',
          finished: expect.any(Number),
        },
        expect.any(Number),
      );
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
      const ticket: PipelineTicket = buildPipelineTicket({ runs });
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
