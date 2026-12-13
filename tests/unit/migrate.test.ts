import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { resolve } from 'path';
import { vi } from 'vitest';
import { Pool } from 'pg';

// NOTE: no .env on disk, no database: the migration's env comes from the stubs below
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('pg', () => ({
  Pool: vi.fn(function (): { end: () => void } {
    return { end: vi.fn() };
  }),
}));

vi.mock('drizzle-orm/node-postgres', () => ({ drizzle: vi.fn((): object => ({})) }));
vi.mock('drizzle-orm/node-postgres/migrator', () => ({ migrate: vi.fn() }));
// NOTE: the API's env and logger read every setting, so the migration must import neither
vi.mock('../../src/helpers/env', (): never => {
  throw new Error('migrate.ts imported helpers/env');
});

vi.mock('../../src/helpers/logger', (): never => {
  throw new Error('migrate.ts imported helpers/logger');
});

describe('When running the migration script', function () {
  const databaseUrl: string = 'postgres://postgres:postgres@localhost:5432/forge';
  const migrationsFolder: string = resolve('src/integrations/postgres/migrations');

  beforeEach(function () {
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

    await vi.waitFor(() => expect(migrate).toHaveBeenCalledWith({}, { migrationsFolder }));

    expect(Pool).toHaveBeenCalledWith({ connectionString: databaseUrl });
    expect(drizzle).toHaveBeenCalledOnce();
    expect(process.exit).not.toHaveBeenCalled();
  });
});
