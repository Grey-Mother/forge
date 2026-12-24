import { closeClients, register, Client } from './helpers/graceful-shutdown';
import { PipelineService } from './servers/pipeline/pipeline.service';
import { ArtifactsModel } from './servers/artifacts/artifacts.model';
import { KafkaProducer } from './integrations/kafka/kafka.producer';
import { TicketsService } from './servers/tickets/tickets.service';
import { BudgetService } from './servers/budget/budget.service';
import { TokensService } from './servers/tokens/tokens.service';
import { GitHubApps } from './integrations/github/github.apps';
import { TicketsModel } from './servers/tickets/tickets.model';
import { OidcClient } from './integrations/oidc/oidc.client';
import { Pipeline } from './servers/pipeline/pipeline.types';
import { BudgetModel } from './servers/budget/budget.model';
import { TokensModel } from './servers/tokens/tokens.model';
import { AuthService } from './servers/auth/auth.service';
import { UsersModel } from './servers/users/users.model';
import { Postgres, Pg } from './integrations/postgres';
import { AuthModel } from './servers/auth/auth.model';
import { Callback, exit } from './helpers/utils';
import { Common } from './helpers/constants';
import { createApplication } from './app';
import { logger } from './helpers/logger';
import { env } from './helpers/env';
import http, { Server } from 'http';
import Koa from 'koa';

// NOTE: the models and services the app serves, built once from the clients
interface Wired {
  ticketsModel: TicketsModel;
  artifactsModel: ArtifactsModel;
  ticketsService: TicketsService;
  budgetService: BudgetService;
  usersModel: UsersModel;
  authService: AuthService;
  tokensService: TokensService;
  github: GitHubApps;
}

async function startServer(clients: Client[], producer: KafkaProducer): Promise<void> {
  // NOTE: first, so a missing or invalid pipeline file stops forge before it connects to anything
  const pipelineService: PipelineService = new PipelineService();
  const pipeline: Pipeline = await pipelineService.load(env.PIPELINE_CONFIG_PATH);
  const pg: Postgres = await Pg.init();

  await producer.connect();

  const wired: Wired = wire(pg, producer, pipeline);
  const { ticketsModel, artifactsModel, ticketsService, budgetService }: Wired = wired;
  const { usersModel, authService, tokensService, github }: Wired = wired;

  await fillOrganization(ticketsModel, github);

  const app: Koa = await createApplication(
    ticketsModel,
    ticketsService,
    artifactsModel,
    pipelineService,
    budgetService,
    usersModel,
    authService,
    tokensService,
    github,
  );

  const server: Server = serve(app.callback());

  ticketsService.startSweep();

  register({
    server,
    clients: [...clients, ticketsService],
    events: Common.SHUTDOWN_SIGNALS,
    shutdownDelay: env.SERVER_SHUTDOWN_DELAY,
    forceShutdownTimeout: env.SERVER_SHUTDOWN_TIMEOUT,
  });

  server.listen(env.PORT);

  logger.info(`Server listening on port: ${env.PORT}`);
}

function wire(pg: Postgres, producer: KafkaProducer, pipeline: Pipeline): Wired {
  const ticketsModel: TicketsModel = new TicketsModel(pg);
  const artifactsModel: ArtifactsModel = new ArtifactsModel(pg);
  // NOTE: read here, so an organization's missing or unreadable App stops forge at its start
  const github: GitHubApps = GitHubApps.load();
  const budgetModel: BudgetModel = new BudgetModel(pg);
  const budgetService: BudgetService = new BudgetService(budgetModel);
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    artifactsModel,
    producer,
    github,
    pipeline,
    budgetService,
  );

  const usersModel: UsersModel = new UsersModel(pg);
  const authModel: AuthModel = new AuthModel(pg);
  const oidc: OidcClient = new OidcClient();
  const authService: AuthService = new AuthService(authModel, usersModel, oidc);
  const tokensModel: TokensModel = new TokensModel(pg);
  const tokensService: TokensService = new TokensService(tokensModel);

  const wired: Wired = {
    ticketsModel,
    artifactsModel,
    ticketsService,
    budgetService,
    usersModel,
    authService,
    tokensService,
    github,
  };

  return wired;
}

// NOTE: at every start, as a pod of the version before can still save a ticket without one during a rollout
async function fillOrganization(ticketsModel: TicketsModel, github: GitHubApps): Promise<void> {
  const organization: string = github.defaultOrganization;
  const filled: number = await ticketsModel.fillOrganization(organization);

  if (filled)
    logger.info({ organization, filled }, 'Gave tickets without an organization the default one');
}

function serve(callback: Callback): Server {
  const server: Server = http.createServer();

  server.keepAliveTimeout = env.SERVER_KEEP_ALIVE_TIMEOUT;

  // NOTE: Koa's callback returns a promise, and the 'request' listener is void, so it is not awaited
  server.on('request', (req, res): void => {
    void callback(req, res);
  });

  return server;
}

void (async function run(): Promise<void> {
  // NOTE: every client implements close(), which graceful-shutdown calls
  const producer: KafkaProducer = new KafkaProducer();
  const clients: Client[] = [Pg, producer];

  try {
    logger.info('Starting server...');

    if (env.AUTH_DISABLED)
      logger.warn('AUTH_DISABLED is true: there is no sign-in and every request acts as an admin');

    await startServer(clients, producer);
  } catch (err) {
    logger.error({ err }, `An error occurred during server initialization...`);

    await closeClients(clients);

    exit(1);
  }
})();
