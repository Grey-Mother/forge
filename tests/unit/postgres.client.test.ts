import { Pg } from '../../src/integrations/postgres';
import { Pool } from 'pg';
import { vi } from 'vitest';

// function, not an arrow: the client calls it with `new`.
vi.mock('pg', () => ({ Pool: vi.fn(function () {}) }));
vi.mock('drizzle-orm/node-postgres', () => ({ drizzle: () => ({ execute: vi.fn() }) }));
vi.mock('../../src/helpers/env', () => ({
  env: {
    DATABASE_URL: 'postgres://localhost:5432/forge',
    APP_NAME: 'forge',
    DATABASE_STATEMENT_TIMEOUT: 10_000,
  },
}));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('When initializing the Postgres client', function () {
  it('should bound the wait for a connection and for every statement', async function () {
    await Pg.init();

    expect(Pool).toHaveBeenCalledWith({
      connectionString: 'postgres://localhost:5432/forge',
      application_name: 'forge',
      connectionTimeoutMillis: 5_000,
      statement_timeout: 10_000,
    });
  });
});
