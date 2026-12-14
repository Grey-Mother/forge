import { setTimeout } from 'timers/promises';
import { logger } from './logger';
import { exit } from './utils';
import { Server } from 'http';

export type Client = {
  shutdownPriority: number;
  close(): Promise<void> | void;
};

interface Options {
  server: Server;
  events: string[];
  clients: Client[];
  forceShutdownTimeout?: number;
  shutdownDelay?: number;
}

let inProgress: boolean = false;

// NOTE: a rejection escaping a fire-and-forget shutdown would keep the process alive until SIGKILL
async function exitOnShutdownFailure(shutdownTask: Promise<void>): Promise<void> {
  try {
    await shutdownTask;
  } catch (err) {
    logger.error({ err }, 'Graceful shutdown failed; forcing exit...');

    exit(1);
  }
}

export function register(opts: Options): void {
  logger.info(`Setting graceful shutdown...`);

  opts.events.forEach((event: string): void => {
    process.on(event.toUpperCase(), (): void => {
      logger.info(`Server received an '${event}' event...`);

      void exitOnShutdownFailure(shutdown(opts));
    });
  });
}

export async function shutdown(opts: Options): Promise<void> {
  if (inProgress) {
    logger.info(`Graceful shutdown already in progress...`);

    return;
  }

  inProgress = true;

  const { server, forceShutdownTimeout, shutdownDelay, clients } = opts;

  logger.info(`Starting graceful shutdown...`);
  logger.info(`Waiting ${shutdownDelay}ms before shutdown...`);

  await setTimeout(shutdownDelay);

  logger.info('Closing the HTTP server...');

  // NOTE: cancels the force-shutdown backstop, so clients are not closed by both paths
  const forceShutdown: AbortController = new AbortController();

  // NOTE: the callback runs on 'close', once every existing connection has ended
  server.close((err: Error | undefined): void => {
    forceShutdown.abort();

    void exitOnShutdownFailure(onServerClosed(err, clients));
  });

  await forceCloseAfterTimeout(forceShutdownTimeout, clients, forceShutdown.signal);
}

// NOTE: the backstop when the server does not close within the timeout
async function forceCloseAfterTimeout(
  forceShutdownTimeout: number | undefined,
  clients: Client[],
  signal: AbortSignal,
): Promise<void> {
  logger.info(
    `Waiting ${forceShutdownTimeout}ms for the HTTP server to close, before forcing shutdown...`,
  );

  try {
    await setTimeout(forceShutdownTimeout, undefined, { signal });
  } catch {
    // NOTE: aborted: the HTTP server closed in time and owns the shutdown from here
    return;
  }

  logger.error(`Server did not close on time, forcing shutdown...`);
  await closeClients(clients);
  logger.error(`Graceful shutdown has finished with errors...`);

  exit(1);
}

async function onServerClosed(err: Error | undefined, clients: Client[]): Promise<void> {
  if (err !== undefined) {
    logger.error({ err }, 'Failed to close HTTP server...');
    await closeClients(clients);

    exit(1);
    return;
  }

  logger.info(`HTTP server closed...`);
  await closeClients(clients);
  logger.info(`Graceful shutdown has finished successfully...`);

  exit(0);
}

export async function closeClients(clients: Client[] = []): Promise<void> {
  if (!clients.length) return;

  logger.info(`Closing clients...`);

  const sortedClients: Client[] = sortClientsByShutdownPriority(clients);

  for (const client of sortedClients) {
    try {
      // NOTE: sequential on purpose: clients close in priority order, not in parallel
      await client.close();
    } catch (err) {
      logger.error({ err }, `Failed to close client...`);
    }
  }
}

export function sortClientsByShutdownPriority(clients: Client[]): Client[] {
  const sorted: Client[] = [...clients].toSorted(
    (clientA: Client, clientB: Client) => clientA.shutdownPriority - clientB.shutdownPriority,
  );

  return sorted;
}
