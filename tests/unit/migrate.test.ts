import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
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

  beforeEach(function () {
    databaseUrl = 'postgres://postgres:postgres@localhost:5432/forge';
    migrationsFolder = resolve('src/integrations/postgres/migrations');
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubEnv('LOG_LEVEL', undefined);
    vi.spyOn(process, 'exit').mockImplementation((): never => {
      throw new Error('process.exit');
    });
  });

  afterEach(function () {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('should apply the migrations with only DATABASE_URL set', async function () {
    await vi.importActual('../../src/integrations/postgres/migrate');

    await vi.waitFor((): void => {
      expect(migrate).toHaveBeenCalledWith({}, { migrationsFolder });
    });

    expect(Pool).toHaveBeenCalledWith({ connectionString: databaseUrl });
    expect(drizzle).toHaveBeenCalledOnce();
    expect(process.exit).not.toHaveBeenCalled();
  });
});
