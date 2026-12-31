import { AiCredentialsService } from './servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from './servers/ai-credentials/ai-credentials.model';
import { McpServersService } from './servers/mcp-servers/mcp-servers.service';
import { closeClients, register, Client } from './helpers/graceful-shutdown';
import { McpServersModel } from './servers/mcp-servers/mcp-servers.model';
import { createOauthProvider } from './integrations/oauth/oauth.provider';
import { PipelineService } from './servers/pipeline/pipeline.service';
import { ArtifactsModel } from './servers/artifacts/artifacts.model';
import { KafkaProducer } from './integrations/kafka/kafka.producer';
import { TicketsService } from './servers/tickets/tickets.service';
import { ReportsService } from './servers/reports/reports.service';
import { BudgetService } from './servers/budget/budget.service';
import { TokensService } from './servers/tokens/tokens.service';
import { SlackClient } from './integrations/slack/slack.client';
import { ModelsService } from './servers/models/models.service';
import { ReportsModel } from './servers/reports/reports.model';
import { GitHubApps } from './integrations/github/github.apps';
import { TicketsModel } from './servers/tickets/tickets.model';
import { StatsService } from './servers/stats/stats.service';
import { OidcClient } from './integrations/oidc/oidc.client';
import { Pipeline } from './servers/pipeline/pipeline.types';
import { OauthService } from './servers/oauth/oauth.service';
import { ModelsModel } from './servers/models/models.model';
import { BudgetModel } from './servers/budget/budget.model';
import { TokensModel } from './servers/tokens/tokens.model';
import { LlmClient } from './integrations/llm/llm.client';
import { AuthService } from './servers/auth/auth.service';
import { OauthModel } from './servers/oauth/oauth.model';
import { StatsModel } from './servers/stats/stats.model';
import { UsersModel } from './servers/users/users.model';
import { Postgres, Pg } from './integrations/postgres';
import { hasGateway, isPolled } from './helpers/setup';
import { AuthModel } from './servers/auth/auth.model';
import { Callback, exit } from './helpers/utils';
import { Common } from './helpers/constants';
import { createApplication } from './app';
import { logger } from './helpers/logger';
import Provider from 'oidc-provider';
import { env } from './helpers/env';
import http, { Server } from 'http';
import Koa from 'koa';

// NOTE: the models and services the app serves, built once from the clients
interface Wired {
  ticketsModel: TicketsModel;
  artifactsModel: ArtifactsModel;
  ticketsService: TicketsService;
  modelsService: ModelsService;
  budgetService: BudgetService;
  statsService: StatsService;
  usersModel: UsersModel;
  authService: AuthService;
  tokensService: TokensService;
  oauthService?: OauthService;
  aiCredentialsService: AiCredentialsService;
  mcpServersService: McpServersService;
  reportsService: ReportsService;
  github: GitHubApps;
}

async function startServer(clients: Client[], producer?: KafkaProducer): Promise<void> {
  // NOTE: first, so a missing or invalid pipeline file stops forge before it connects to anything
  const pipelineService: PipelineService = new PipelineService(env.SLACK_CHANNEL);
  const pipeline: Pipeline = await pipelineService.load(env.PIPELINE_CONFIG_PATH);
  const pg: Postgres = await Pg.init();

  if (producer) await producer.connect();

  const wired: Wired = wire(pg, pipeline, producer);
  const { ticketsModel, artifactsModel, ticketsService, budgetService, statsService }: Wired =
    wired;
  const { usersModel, authService, tokensService, aiCredentialsService, github }: Wired = wired;
  const { oauthService, modelsService, mcpServersService, reportsService }: Wired = wired;

  await fillOrganization(ticketsModel, github);

  const app: Koa = await createApplication(
    ticketsModel,
    ticketsService,
    artifactsModel,
    modelsService,
    budgetService,
    statsService,
    usersModel,
    authService,
    tokensService,
    aiCredentialsService,
    mcpServersService,
    github,
    oauthService,
  );

  const server: Server = serve(app.callback());

  ticketsService.startSweep();
  reportsService.startSweep();

  register({
    server,
    clients: [...clients, ticketsService, reportsService],
    events: Common.SHUTDOWN_SIGNALS,
    shutdownDelay: env.SERVER_SHUTDOWN_DELAY,
    forceShutdownTimeout: env.SERVER_SHUTDOWN_TIMEOUT,
  });

  server.listen(env.PORT);

  logger.info(`Server listening on port: ${env.PORT}`);
}

// NOTE: none with AUTH_DISABLED, as then nobody signs in
function wireOauth(
  oauthModel: OauthModel,
  usersModel: UsersModel,
  authService: AuthService,
): OauthService | undefined {
  if (env.AUTH_DISABLED) return undefined;

  const provider: Provider = createOauthProvider(oauthModel, usersModel);
  const oauthService: OauthService = new OauthService(provider, oauthModel, authService);

  return oauthService;
}

function wire(pg: Postgres, pipeline: Pipeline, producer?: KafkaProducer): Wired {
  const ticketsModel: TicketsModel = new TicketsModel(pg);
  const artifactsModel: ArtifactsModel = new ArtifactsModel(pg);
  // NOTE: read here, so an organization's missing or unreadable App stops forge at its start
  const github: GitHubApps = GitHubApps.load();
  // NOTE: read here, so a channel without a token stops forge at its start
  const slack: SlackClient | undefined = SlackClient.load();
  const budgetModel: BudgetModel = new BudgetModel(pg);
  const budgetService: BudgetService = new BudgetService(budgetModel);
  const aiCredentialsModel: AiCredentialsModel = new AiCredentialsModel(pg);
  const aiCredentialsService: AiCredentialsService = new AiCredentialsService(aiCredentialsModel);
  const mcpServersService: McpServersService = wireMcpServers(pg);
  const modelsService: ModelsService = wireModels(pg, pipeline);
  const ticketsService: TicketsService = new TicketsService(
    ticketsModel,
    artifactsModel,
    producer,
    github,
    pipeline,
    budgetService,
    aiCredentialsService,
    mcpServersService,
    modelsService,
    slack,
  );

  const reportsService: ReportsService = wireReports(pg, github, slack);
  const statsModel: StatsModel = new StatsModel(pg);
  const statsService: StatsService = new StatsService(statsModel);
  const usersModel: UsersModel = new UsersModel(pg);
  const authService: AuthService = wireAuth(pg, usersModel);
  const tokensModel: TokensModel = new TokensModel(pg);
  const oauthModel: OauthModel = new OauthModel(pg);
  const tokensService: TokensService = new TokensService(tokensModel, oauthModel);
  const oauthService: OauthService | undefined = wireOauth(oauthModel, usersModel, authService);

  return {
    ticketsModel,
    artifactsModel,
    ticketsService,
    modelsService,
    budgetService,
    statsService,
    usersModel,
    authService,
    tokensService,
    oauthService,
    aiCredentialsService,
    mcpServersService,
    reportsService,
    github,
  };
}

function wireModels(pg: Postgres, pipeline: Pipeline): ModelsService {
  const modelsModel: ModelsModel = new ModelsModel(pg);
  const llmClient: LlmClient | undefined = hasGateway() ? new LlmClient() : undefined;
  const modelsService: ModelsService = new ModelsService(modelsModel, llmClient, pipeline);

  return modelsService;
}

function wireReports(pg: Postgres, github: GitHubApps, slack?: SlackClient): ReportsService {
  const reportsModel: ReportsModel = new ReportsModel(pg);
  const reportsService: ReportsService = new ReportsService(reportsModel, github, slack);

  return reportsService;
}

function wireMcpServers(pg: Postgres): McpServersService {
  const mcpServersModel: McpServersModel = new McpServersModel(pg);
  const mcpServersService: McpServersService = new McpServersService(mcpServersModel);

  return mcpServersService;
}

function wireAuth(pg: Postgres, usersModel: UsersModel): AuthService {
  const authModel: AuthModel = new AuthModel(pg);
  const oidc: OidcClient = new OidcClient();
  const authService: AuthService = new AuthService(authModel, usersModel, oidc);

  return authService;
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

// NOTE: none with RUN_QUEUE=poll, as the controller then asks forge for the runs
function createProducer(): KafkaProducer | undefined {
  if (isPolled()) return undefined;

  const producer: KafkaProducer = new KafkaProducer();

  return producer;
}

void (async function run(): Promise<void> {
  const producer: KafkaProducer | undefined = createProducer();
  // NOTE: every client implements close(), which graceful-shutdown calls
  const clients: Client[] = [Pg, ...(producer ? [producer] : [])];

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
