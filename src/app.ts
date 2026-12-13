import { TicketsOrchestrator } from './servers/tickets/tickets.orchestrator';
import { artifactsRouter } from './servers/artifacts/artifacts.routes';
import { ArtifactsModel } from './servers/artifacts/artifacts.model';
import { TicketsService } from './servers/tickets/tickets.service';
import { koaMiddleware as metrics } from 'prometheus-api-metrics';
import { ticketsRouter } from './servers/tickets/tickets.routes';
import { TicketsModel } from './servers/tickets/tickets.model';
import { koaPinoLogger } from './middlewares/koa-pino-logger';
import { healthRouter } from './servers/health/health.routes';
import { gatesRouter } from './servers/gates/gates.routes';
import { hooksRouter } from './servers/hooks/hooks.routes';
import { errorHandler } from './middlewares/error-handler';
import { contextMiddleware } from './middlewares/context';
import { Runs } from './helpers/constants';
import { logger } from './helpers/logger';
import bodyParser from 'koa-bodyparser';
import { exit } from './helpers/utils';
import { env } from './helpers/env';
import Koa from 'koa';

['unhandledRejection', 'uncaughtException'].forEach((event: string): void => {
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
  orchestrator: TicketsOrchestrator,
  artifactsModel: ArtifactsModel,
): Promise<Koa> {
  logger.info('Starting application...');

  const app = new Koa();

  app.use(koaPinoLogger());
  app.use(errorHandler());
  app.use(metrics());
  app.use(contextMiddleware());
  // NOTE: the limit is the run report's, the largest body forge accepts
  app.use(bodyParser({ jsonLimit: Runs.REPORT_BODY_LIMIT }));

  app.use(healthRouter());
  app.use(ticketsRouter(ticketsModel, ticketsService, orchestrator));
  app.use(gatesRouter(ticketsModel, orchestrator));
  app.use(hooksRouter(orchestrator));
  app.use(artifactsRouter(artifactsModel));

  return app;
}

export { createApplication };
