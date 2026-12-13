import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { exit } from '../../src/helpers/utils';
import pino, { Logger } from 'pino';
import { resolve } from 'path';
import { vi } from 'vitest';
import { Pool } from 'pg';

// NOTE: no .env on disk, no database: the migration's env comes from the stubs below
vi.mock('dotenv', (): object => ({ default: { config: vi.fn() } }));
vi.mock('pg', (): object => ({
  Pool: vi.fn(function (): { end: () => void } {
    return { end: vi.fn() };
  }),
}));

vi.mock('drizzle-orm/node-postgres', (): object => ({ drizzle: vi.fn((): object => ({})) }));
vi.mock('drizzle-orm/node-postgres/migrator', (): object => ({ migrate: vi.fn() }));
// NOTE: a mock logger prints nothing during the run, and shows what the script logged
vi.mock('pino', (): object => ({
  default: Object.assign(
    vi.fn((): object => ({ info: vi.fn(), fatal: vi.fn() })),
    { stdTimeFunctions: { isoTime: vi.fn() } },
  ),
}));

vi.mock('../../src/helpers/utils', (): object => ({ exit: vi.fn() }));
// NOTE: the API's env and logger read every setting, so the migration must import neither
vi.mock('../../src/helpers/env', (): never => {
  throw new Error('migrate.ts imported helpers/env');
});

vi.mock('../../src/helpers/logger', (): never => {
  throw new Error('migrate.ts imported helpers/logger');
});

describe('When running the migration script', function () {
  let databaseUrl: string;
  let migrationsFolder: string;

  // NOTE: the script runs on import, so each test imports a fresh copy of it
  async function runScript(): Promise<void> {
    vi.resetModules();

    await vi.importActual('../../src/integrations/postgres/migrate');
  }

  function pool(): Pool {
    const created: Pool = vi.mocked(Pool).mock.results[0].value;

    return created;
  }

  function logger(): Logger {
    const created: Logger = vi.mocked(pino).mock.results[0].value;

    return created;
  }

  beforeEach(function () {
    databaseUrl = 'postgres://postgres:postgres@localhost:5432/forge';
    migrationsFolder = resolve('src/integrations/postgres/migrations');
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('LOG_LEVEL', undefined);
  });

  afterEach(function () {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it('should apply the migrations with only DATABASE_URL set, then close the pool', async function () {
    await runScript();

    await vi.waitFor((): void => {
      expect(pool().end).toHaveBeenCalledOnce();
    });

    expect(Pool).toHaveBeenCalledWith({ connectionString: databaseUrl });
    expect(drizzle).toHaveBeenCalledOnce();
    expect(migrate).toHaveBeenCalledWith({}, { migrationsFolder });
    expect(logger().info).toHaveBeenCalledWith('Database migrations applied');
    expect(exit).not.toHaveBeenCalled();
  });

  it('should log the error, close the pool and exit with 1 when a migration fails', async function () {
    const error: Error = new Error('relation "tickets" already exists');

    vi.mocked(migrate).mockRejectedValueOnce(error);

    await runScript();

    await vi.waitFor((): void => {
      expect(exit).toHaveBeenCalledWith(1);
    });

    expect(pool().end).toHaveBeenCalledOnce();
    expect(logger().fatal).toHaveBeenCalledWith({ err: error }, 'Database migrations failed');
    expect(logger().info).not.toHaveBeenCalled();
  });
});
