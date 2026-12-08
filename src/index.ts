import { register, closeClients, Client } from './helpers/graceful-shutdown';
import { Pg, Postgres } from './integrations/postgres';
import { TicketsModel } from './servers/tickets/tickets.model';
import { createApplication } from './app';
import { logger } from './helpers/logger';
import { Callback, exit } from './helpers/utils';
import { env } from './helpers/env';
import http, { Server } from 'http';

async function startServer(clients: Client[]): Promise<void> {
  const pg: Postgres = await Pg.init();
  const ticketsModel: TicketsModel = new TicketsModel(pg);

  const app = await createApplication(ticketsModel);
  const server: Server = http.createServer();
  const callback: Callback = app.callback();

  server.keepAliveTimeout = env.SERVER_KEEP_ALIVE_TIMEOUT;

  // Koa's callback resolves a promise per request; the 'request' listener is void, so fire-and-forget.
  server.on('request', (req, res): void => {
    void callback(req, res);
  });

  register({
    server,
    clients,
    events: ['SIGINT', 'SIGTERM'],
    shutdownDelay: env.SERVER_SHUTDOWN_DELAY,
    forceShutdownTimeout: env.SERVER_SHUTDOWN_TIMEOUT,
  });

  server.listen(env.PORT);

  logger.info(`Server listening on port: ${env.PORT}`);
}

void (async function run(): Promise<void> {
  // Add clients here. Each must implement close() for graceful-shutdown.
  const clients: Client[] = [Pg];

  try {
    logger.info('Starting server...');

    await startServer(clients);
  } catch (err) {
    logger.error({ err }, `An error occurred during server initialization...`);

    await closeClients(clients);

    exit(1);
  }
})();
