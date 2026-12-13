import { TicketsPullRequests } from './servers/tickets/tickets.pull-requests';
import { register, closeClients, Client } from './helpers/graceful-shutdown';
import { TicketsOrchestrator } from './servers/tickets/tickets.orchestrator';
import { TicketsGitHubHook } from './servers/tickets/tickets.github-hook';
import { ArtifactsService } from './servers/artifacts/artifacts.service';
import { ArtifactsModel } from './servers/artifacts/artifacts.model';
import { KafkaProducer } from './integrations/kafka/kafka.producer';
import { GitHubClient } from './integrations/github/github.client';
import { TicketsService } from './servers/tickets/tickets.service';
import { TicketsMerges } from './servers/tickets/tickets.merges';
import { TicketsGates } from './servers/tickets/tickets.gates';
import { TicketsModel } from './servers/tickets/tickets.model';
import { Pg, Postgres } from './integrations/postgres';
import { Callback, exit } from './helpers/utils';
import { createApplication } from './app';
import { logger } from './helpers/logger';
import { env } from './helpers/env';
import http, { Server } from 'http';

// NOTE: the models and services the app serves, built once from the clients
interface Wired {
  ticketsModel: TicketsModel;
  artifactsModel: ArtifactsModel;
  ticketsService: TicketsService;
  orchestrator: TicketsOrchestrator;
}

async function startServer(clients: Client[], producer: KafkaProducer): Promise<void> {
  const pg: Postgres = await Pg.init();
  await producer.connect();

  const { ticketsModel, artifactsModel, ticketsService, orchestrator }: Wired = wire(pg, producer);
  const app = await createApplication(ticketsModel, ticketsService, orchestrator, artifactsModel);
  const server: Server = serve(app.callback());

  orchestrator.startSweep();

  register({
    server,
    clients: [...clients, orchestrator],
    events: ['SIGINT', 'SIGTERM'],
    shutdownDelay: env.SERVER_SHUTDOWN_DELAY,
    forceShutdownTimeout: env.SERVER_SHUTDOWN_TIMEOUT,
  });

  server.listen(env.PORT);

  logger.info(`Server listening on port: ${env.PORT}`);
}

function wire(pg: Postgres, producer: KafkaProducer): Wired {
  const ticketsModel: TicketsModel = new TicketsModel(pg);
  const artifactsModel: ArtifactsModel = new ArtifactsModel(pg);
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    artifactsModel,
    artifactsService,
    producer,
  );
  const github: GitHubClient = new GitHubClient();
  const pullRequests: TicketsPullRequests = new TicketsPullRequests(ticketsModel, github);
  const merges: TicketsMerges = new TicketsMerges(ticketsModel, ticketsService, pullRequests);
  const gates: TicketsGates = new TicketsGates(ticketsModel, merges);
  const hook: TicketsGitHubHook = new TicketsGitHubHook(ticketsModel, merges);
  const orchestrator: TicketsOrchestrator = new TicketsOrchestrator(
    ticketsModel,
    ticketsService,
    merges,
    gates,
    hook,
  );

  const wired: Wired = { ticketsModel, artifactsModel, ticketsService, orchestrator };

  return wired;
}

function serve(callback: Callback): Server {
  const server: Server = http.createServer();

  server.keepAliveTimeout = env.SERVER_KEEP_ALIVE_TIMEOUT;

  // Koa's callback resolves a promise per request; the 'request' listener is void, so fire-and-forget.
  server.on('request', (req, res): void => {
    void callback(req, res);
  });

  return server;
}

void (async function run(): Promise<void> {
  // Add clients here. Each must implement close() for graceful-shutdown.
  const producer: KafkaProducer = new KafkaProducer();
  const clients: Client[] = [Pg, producer];

  try {
    logger.info('Starting server...');

    await startServer(clients, producer);
  } catch (err) {
    logger.error({ err }, `An error occurred during server initialization...`);

    await closeClients(clients);

    exit(1);
  }
})();
