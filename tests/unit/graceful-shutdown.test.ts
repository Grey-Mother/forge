import { closeClients, shutdown, Client } from '../../src/helpers/graceful-shutdown';
import { Server } from 'http';
import { vi } from 'vitest';

vi.mock('../../src/helpers/utils', () => ({ exit: vi.fn() }));
// logger pulls in env.ts, which hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When the HTTP server closes before the force-shutdown timeout', function () {
  it('should close each client exactly once', async function () {
    const client: Client = { shutdownPriority: 1, close: vi.fn() };
    // Closes immediately, like a server with no open connections.
    const server = {
      close: (cb: (err?: Error) => void) => setTimeout(cb, 0),
    } as unknown as Server;

    await shutdown({
      server,
      clients: [client],
      events: [],
      shutdownDelay: 0,
      forceShutdownTimeout: 50,
    });

    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(client.close).toHaveBeenCalledTimes(1);
  });
});

describe('When a client fails to close', function () {
  it('should still close the clients after it', async function () {
    const failing: Client = {
      shutdownPriority: 1,
      close: vi.fn().mockRejectedValue(new Error('disconnect failed')),
    };
    const next: Client = { shutdownPriority: 2, close: vi.fn() };

    await closeClients([next, failing]);

    expect(failing.close).toHaveBeenCalledTimes(1);
    expect(next.close).toHaveBeenCalledTimes(1);
  });
});
