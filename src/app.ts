import { AiCredentialsService } from './servers/ai-credentials/ai-credentials.service';
import { aiCredentialsRouter } from './servers/ai-credentials/ai-credentials.routes';
import { organizationsRouter } from './servers/organizations/organizations.routes';
import { interactionsRouter, oauthRouter } from './servers/oauth/oauth.routes';
import { ticketsRouter, agentRouter } from './servers/tickets/tickets.routes';
import { McpServersService } from './servers/mcp-servers/mcp-servers.service';
import { mcpServersRouter } from './servers/mcp-servers/mcp-servers.routes';
import { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { artifactsRouter } from './servers/artifacts/artifacts.routes';
import { ArtifactsModel } from './servers/artifacts/artifacts.model';
import { controllerRouter } from './servers/tickets/tickets.routes';
import { pipelineRouter } from './servers/pipeline/pipeline.routes';
import { TicketsService } from './servers/tickets/tickets.service';
import { koaMiddleware as metrics } from 'prometheus-api-metrics';
import { ModelsService } from './servers/models/models.service';
import { BudgetService } from './servers/budget/budget.service';
import { TokensService } from './servers/tokens/tokens.service';
import { GitHubApps } from './integrations/github/github.apps';
import { TicketsModel } from './servers/tickets/tickets.model';
import { modelsRouter } from './servers/models/models.routes';
import { koaPinoLogger } from './middlewares/koa-pino-logger';
import { healthRouter } from './servers/health/health.routes';
import { budgetRouter } from './servers/budget/budget.routes';
import { tokensRouter } from './servers/tokens/tokens.routes';
import { OauthService } from './servers/oauth/oauth.service';
import { StatsService } from './servers/stats/stats.service';
import { statsRouter } from './servers/stats/stats.routes';
import { usersRouter } from './servers/users/users.routes';
import { gatesRouter } from './servers/gates/gates.routes';
import { hooksRouter } from './servers/hooks/hooks.routes';
import { errorHandler } from './middlewares/error-handler';
import { AuthService } from './servers/auth/auth.service';
import { UsersModel } from './servers/users/users.model';
import { authRouter } from './servers/auth/auth.routes';
import { mcpRouter } from './servers/mcp/mcp.routes';
import Koa, { Middleware, Context, Next } from 'koa';
import { challenge } from './middlewares/challenge';
import { loadSkill } from './servers/mcp/mcp.skill';
import { Common, Runs } from './helpers/constants';
import { BadRequestError } from './helpers/errors';
import { identity } from './middlewares/identity';
import { context } from './middlewares/context';
import { isPolled } from './helpers/setup';
import { logger } from './helpers/logger';
import bodyParser from 'koa-bodyparser';
import { exit } from './helpers/utils';
import { env } from './helpers/env';

Common.PROCESS_ERROR_EVENTS.forEach((event: string): void => {
  process.on(event, (err: unknown): void => {
    if (!env.EXIT_ON_PROCESS_ERROR) {
      logger.fatal({ err }, `${event} detected; staying alive...`);

      return;
    }

    logger.fatal({ err }, `${event} detected; exiting...`);

    exit(1);
  });
});

// NOTE: the metrics middleware answers its paths and still calls the next one, which would ask for a session
function endMetrics(): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    if (!Common.METRICS_PATHS.includes(ctx.path)) await next();
  };
}

// NOTE: the parser's own message quotes the body around the mistake, which can be a token
function refuseBody(err: Error): never {
  if (err instanceof SyntaxError) throw new BadRequestError('The body is not valid JSON');

  throw err;
}

function useCommon(app: Koa, oauthService?: OauthService): void {
  app.use(koaPinoLogger());
  app.use(challenge());
  app.use(errorHandler());
  app.use(metrics());
  app.use(endMetrics());
  app.use(context());

  if (oauthService) app.use(oauthRouter(oauthService));

  // NOTE: the limit is the run report's, the largest body forge accepts
  app.use(bodyParser({ jsonLimit: Runs.REPORT_BODY_LIMIT, onerror: refuseBody }));
}

async function createApplication(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
  artifactsModel: ArtifactsModel,
  modelsService: ModelsService,
  budgetService: BudgetService,
  statsService: StatsService,
  usersModel: UsersModel,
  authService: AuthService,
  tokensService: TokensService,
  aiCredentialsService: AiCredentialsService,
  mcpServersService: McpServersService,
  github: GitHubApps,
  oauthService?: OauthService,
): Promise<Koa> {
  logger.info('Starting application...');

  const app: Koa = new Koa();
  // NOTE: awaited here, so a skill that clients would refuse stops forge at its start
  const skills: SkillCatalog = await loadSkill();

  useCommon(app, oauthService);

  app.use(healthRouter());
  app.use(hooksRouter(ticketsService, github));
  app.use(agentRouter(ticketsModel, ticketsService));
  // NOTE: the runner controller reads it and has no session
  app.use(budgetRouter(budgetService));

  if (isPolled()) app.use(controllerRouter(ticketsService));

  app.use(authRouter(authService));

  // NOTE: every router below needs a signed-in person; one above it is open to anyone who reaches forge
  app.use(identity(authService, tokensService));

  if (oauthService) app.use(interactionsRouter(oauthService));

  app.use(tokensRouter(tokensService));
  app.use(aiCredentialsRouter(aiCredentialsService));
  app.use(usersRouter(usersModel, aiCredentialsService));
  app.use(ticketsRouter(ticketsModel, ticketsService));
  app.use(gatesRouter(ticketsModel, ticketsService));
  app.use(artifactsRouter(artifactsModel));
  app.use(pipelineRouter(modelsService));
  app.use(modelsRouter(modelsService));
  app.use(statsRouter(statsService));
  app.use(organizationsRouter(github));
  app.use(mcpServersRouter(mcpServersService));
  app.use(mcpRouter(skills));

  return app;
}

export { createApplication };
