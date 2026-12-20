import { artifactsRouter } from './servers/artifacts/artifacts.routes';
import { PipelineService } from './servers/pipeline/pipeline.service';
import { ArtifactsModel } from './servers/artifacts/artifacts.model';
import { pipelineRouter } from './servers/pipeline/pipeline.routes';
import { TicketsService } from './servers/tickets/tickets.service';
import { koaMiddleware as metrics } from 'prometheus-api-metrics';
import { ticketsRouter } from './servers/tickets/tickets.routes';
import { BudgetService } from './servers/budget/budget.service';
import { TicketsModel } from './servers/tickets/tickets.model';
import { koaPinoLogger } from './middlewares/koa-pino-logger';
import { healthRouter } from './servers/health/health.routes';
import { budgetRouter } from './servers/budget/budget.routes';
import { gatesRouter } from './servers/gates/gates.routes';
import { hooksRouter } from './servers/hooks/hooks.routes';
import { errorHandler } from './middlewares/error-handler';
import { Common, Runs } from './helpers/constants';
import { context } from './middlewares/context';
import { logger } from './helpers/logger';
import bodyParser from 'koa-bodyparser';
import { exit } from './helpers/utils';
import { env } from './helpers/env';
import Koa from 'koa';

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

async function createApplication(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
  artifactsModel: ArtifactsModel,
  pipelineService: PipelineService,
  budgetService: BudgetService,
): Promise<Koa> {
  logger.info('Starting application...');

  const app: Koa = new Koa();

  app.use(koaPinoLogger());
  app.use(errorHandler());
  app.use(metrics());
  app.use(context());
  // NOTE: the limit is the run report's, the largest body forge accepts
  app.use(bodyParser({ jsonLimit: Runs.REPORT_BODY_LIMIT }));

  app.use(healthRouter());
  app.use(ticketsRouter(ticketsModel, ticketsService));
  app.use(gatesRouter(ticketsModel, ticketsService));
  app.use(hooksRouter(ticketsService));
  app.use(artifactsRouter(artifactsModel));
  app.use(pipelineRouter(pipelineService));
  app.use(budgetRouter(budgetService));

  return app;
}

export { createApplication };
