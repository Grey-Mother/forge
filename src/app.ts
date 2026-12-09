import { koaMiddleware as metrics } from 'prometheus-api-metrics';
import { TicketsOrchestrator } from './servers/tickets/tickets.orchestrator';
import { TicketsService } from './servers/tickets/tickets.service';
import { ticketsRouter } from './servers/tickets/tickets.routes';
import { TicketsModel } from './servers/tickets/tickets.model';
import { koaPinoLogger } from './middlewares/koa-pino-logger';
import { healthRouter } from './servers/health/health.routes';
import { errorHandler } from './middlewares/error-handler';
import { contextMiddleware } from './middlewares/context';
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

const runReportPath: RegExp = /^\/v1\/tickets\/[^/]+\/runs\/[^/]+$/;

async function createApplication(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
  orchestrator: TicketsOrchestrator,
): Promise<Koa> {
  logger.info('Starting application...');

  const app = new Koa();

  app.use(koaPinoLogger());
  app.use(errorHandler());
  app.use(metrics());
  // Run reports carry whole output documents, so they may be up to 10mb; other bodies keep 1mb.
  const parseBody: Koa.Middleware = bodyParser();
  const parseRunReport: Koa.Middleware = bodyParser({ jsonLimit: '10mb' });
  app.use((ctx, next) =>
    ctx.method === 'PATCH' && runReportPath.test(ctx.path)
      ? parseRunReport(ctx, next)
      : parseBody(ctx, next),
  );
  app.use(contextMiddleware());

  app.use(healthRouter());
  app.use(ticketsRouter(ticketsModel, ticketsService, orchestrator));

  return app;
}

export { createApplication };
