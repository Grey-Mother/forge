import { closeClients, register } from '../../src/helpers/graceful-shutdown';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { ReportsService } from '../../src/servers/reports/reports.service';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { ModelsService } from '../../src/servers/models/models.service';
import { LlmClient } from '../../src/integrations/llm/llm.client';
import { logger } from '../../src/helpers/logger';
import { createApplication } from '../../src/app';
import { exit } from '../../src/helpers/utils';
import { vi } from 'vitest';

const env: Record<string, unknown> = vi.hoisted(() => ({
  PORT: 4500,
  PIPELINE_CONFIG_PATH: '/etc/forge/pipeline.yaml',
  AUTH_DISABLED: true,
}));

const producer = { shutdownPriority: 4, connect: vi.fn(), close: vi.fn() };
const Pg = { shutdownPriority: 2, init: vi.fn(), close: vi.fn() };
const server = { on: vi.fn(), listen: vi.fn() };
const orchestrator = { shutdownPriority: 1, startSweep: vi.fn(), close: vi.fn() };
const reportsService = { shutdownPriority: 1, startSweep: vi.fn(), close: vi.fn() };
const pipelineService = { load: vi.fn() };
const budgetService = { getBudget: vi.fn(), isHeld: vi.fn() };
const modelsService = { listModels: vi.fn() };
const slack = { post: vi.fn() };
const github = { defaultOrganization: 'grey-mother' };
const ticketsModel = { fillOrganization: vi.fn() };

// function, not an arrow: index.ts calls it with `new`.
vi.mock('../../src/integrations/kafka/kafka.producer', () => ({
  KafkaProducer: vi.fn(function () {
    return producer;
  }),
}));
vi.mock('../../src/integrations/postgres', () => ({ Pg }));
vi.mock('../../src/servers/artifacts/artifacts.model', () => ({ ArtifactsModel: vi.fn() }));
vi.mock('../../src/servers/tickets/tickets.model', () => ({
  TicketsModel: vi.fn(function () {
    return ticketsModel;
  }),
}));
vi.mock('../../src/servers/budget/budget.model', () => ({ BudgetModel: vi.fn() }));
vi.mock('../../src/servers/budget/budget.service', () => ({
  BudgetService: vi.fn(function () {
    return budgetService;
  }),
}));
vi.mock('../../src/integrations/github/github.apps', () => ({
  GitHubApps: { load: vi.fn(() => github) },
}));
vi.mock('../../src/integrations/slack/slack.client', () => ({
  SlackClient: { load: vi.fn(() => slack) },
}));
vi.mock('../../src/servers/tickets/tickets.service', () => ({
  TicketsService: vi.fn(function () {
    return orchestrator;
  }),
}));
vi.mock('../../src/servers/reports/reports.model', () => ({ ReportsModel: vi.fn() }));
vi.mock('../../src/servers/reports/reports.service', () => ({
  ReportsService: vi.fn(function () {
    return reportsService;
  }),
}));
vi.mock('../../src/servers/pipeline/pipeline.service', () => ({
  PipelineService: vi.fn(function () {
    return pipelineService;
  }),
}));
vi.mock('../../src/servers/models/models.model', () => ({ ModelsModel: vi.fn() }));
vi.mock('../../src/integrations/llm/llm.client', () => ({ LlmClient: vi.fn() }));
vi.mock('../../src/servers/models/models.service', () => ({
  ModelsService: vi.fn(function () {
    return modelsService;
  }),
}));
vi.mock('../../src/app', () => ({ createApplication: vi.fn(() => ({ callback: vi.fn() })) }));
vi.mock('../../src/helpers/graceful-shutdown', () => ({
  register: vi.fn(),
  closeClients: vi.fn(),
}));
vi.mock('../../src/helpers/utils', () => ({ exit: vi.fn() }));
vi.mock('../../src/helpers/env', () => ({ env }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('http', () => ({ default: { createServer: () => server } }));

// index.ts boots on import, so each test imports a fresh copy.
async function boot(): Promise<void> {
  vi.resetModules();

  await vi.importActual('../../src/index');
}

describe('When booting the server', function () {
  beforeEach(function () {
    vi.clearAllMocks();

    ticketsModel.fillOrganization.mockResolvedValue(0);
  });

  it('should register the producer and the sweep for shutdown once it is connected', async function () {
    await boot();

    await vi.waitFor(() => expect(server.listen).toHaveBeenCalledWith(4500));

    expect(pipelineService.load).toHaveBeenCalledExactlyOnceWith('/etc/forge/pipeline.yaml');
    expect(producer.connect).toHaveBeenCalledTimes(1);
    expect(orchestrator.startSweep).toHaveBeenCalledTimes(1);
    expect(reportsService.startSweep).toHaveBeenCalledTimes(1);
    expect(ReportsService).toHaveBeenCalledExactlyOnceWith(expect.anything(), github, slack);
    expect(createApplication).toHaveBeenCalledWith(
      expect.anything(),
      orchestrator,
      expect.anything(),
      modelsService,
      budgetService,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      github,
      undefined,
    );
    expect(register).toHaveBeenCalledWith(
      expect.objectContaining({ clients: [Pg, producer, orchestrator, reportsService] }),
    );
    expect(exit).not.toHaveBeenCalled();
  });

  describe('With RUN_QUEUE=poll', function () {
    beforeEach(function () {
      env.RUN_QUEUE = 'poll';
    });

    afterEach(function () {
      delete env.RUN_QUEUE;
    });

    it('should listen without ever making a Kafka producer', async function () {
      await boot();

      await vi.waitFor(() => expect(server.listen).toHaveBeenCalledWith(4500));

      const [, , given]: unknown[] = vi.mocked(TicketsService).mock.calls[0];

      expect(given).toBeUndefined();
      expect(KafkaProducer).not.toHaveBeenCalled();
      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({ clients: [Pg, orchestrator, reportsService] }),
      );

      expect(exit).not.toHaveBeenCalled();
    });

    it('should close only the database when the start fails', async function () {
      pipelineService.load.mockRejectedValueOnce(new Error('Invalid pipeline config'));

      await boot();

      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

      expect(closeClients).toHaveBeenCalledWith([Pg]);
      expect(KafkaProducer).not.toHaveBeenCalled();
    });
  });

  describe('Without a gateway', function () {
    beforeEach(function () {
      env.LLM_BASE_URL = '';
    });

    afterEach(function () {
      delete env.LLM_BASE_URL;
    });

    it('should ask none for its models', async function () {
      await boot();

      await vi.waitFor(() => expect(server.listen).toHaveBeenCalledWith(4500));

      expect(LlmClient).not.toHaveBeenCalled();
      expect(ModelsService).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        undefined,
        undefined,
      );
    });
  });

  it('should give the tickets without an organization the default one, before it serves', async function () {
    ticketsModel.fillOrganization.mockResolvedValue(3);

    await boot();

    await vi.waitFor(() => expect(server.listen).toHaveBeenCalledWith(4500));

    expect(ticketsModel.fillOrganization).toHaveBeenCalledExactlyOnceWith('grey-mother');
    expect(logger.info).toHaveBeenCalledWith(
      { organization: 'grey-mother', filled: 3 },
      'Gave tickets without an organization the default one',
    );
  });

  it('should close the clients and exit with code 1 when the producer cannot connect', async function () {
    producer.connect.mockRejectedValueOnce(new Error('This server does not host this topic'));

    await boot();

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(closeClients).toHaveBeenCalledWith([Pg, producer]);
    expect(server.listen).not.toHaveBeenCalled();
    expect(orchestrator.startSweep).not.toHaveBeenCalled();
    expect(reportsService.startSweep).not.toHaveBeenCalled();
  });

  it('should log the problems and exit with code 1 when the pipeline file is invalid, before connecting', async function () {
    const err: Error = new Error(
      "Invalid pipeline config '/etc/forge/pipeline.yaml':\n- version: Invalid input: expected 1\n- stations.build: agent 'ghost' is not defined",
    );

    pipelineService.load.mockRejectedValueOnce(err);

    await boot();

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

    expect(logger.error).toHaveBeenCalledWith({ err }, expect.any(String));
    expect(Pg.init).not.toHaveBeenCalled();
    expect(producer.connect).not.toHaveBeenCalled();
    expect(server.listen).not.toHaveBeenCalled();
  });
});
