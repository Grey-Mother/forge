import { vi } from 'vitest';

// No .env on disk: every value comes from the stubs below.
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

describe('When loading the migration environment', function () {
  const exitError: Error = new Error('process.exit');
  const databaseUrl: string = 'postgres://postgres:postgres@localhost:5432/forge';

  // NOTE: both settings are stubbed, so a value from the shell's environment never leaks in
  async function loadMigrateEnv(
    overrides: Record<string, string | undefined>,
  ): Promise<Record<string, unknown>> {
    vi.resetModules();

    Object.entries({ DATABASE_URL: undefined, LOG_LEVEL: undefined, ...overrides }).forEach(
      ([key, value]) => vi.stubEnv(key, value),
    );

    const { migrateEnv } = await vi.importActual<{ migrateEnv: Record<string, unknown> }>(
      '../../src/integrations/postgres/migrate.env',
    );
    const loaded: Record<string, unknown> = { ...migrateEnv };

    return loaded;
  }

  beforeEach(function () {
    // envalid reports to console.error and then exits the process.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw exitError;
    });
  });

  afterEach(function () {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('should load with only DATABASE_URL, at log level info', async function () {
    const loaded: Record<string, unknown> = await loadMigrateEnv({ DATABASE_URL: databaseUrl });

    expect(loaded).toStrictEqual({ DATABASE_URL: databaseUrl, LOG_LEVEL: 'info' });
  });

  it('should load without the API settings, even when they are invalid', async function () {
    const loaded: Record<string, unknown> = await loadMigrateEnv({
      DATABASE_URL: databaseUrl,
      LOG_LEVEL: 'debug',
      PORT: 'not-a-port',
    });

    expect(loaded).toStrictEqual({ DATABASE_URL: databaseUrl, LOG_LEVEL: 'debug' });
  });

  it('should exit with a report naming DATABASE_URL when it is missing', async function () {
    const report: string = [
      '\x1b[37m================================\x1b[0m',
      ' \x1b[33mMissing\x1b[0m environment variables:',
      '    \x1b[34mDATABASE_URL\x1b[0m: undefined',
      '\x1b[37m================================\x1b[0m',
    ].join('\n');

    await expect(loadMigrateEnv({})).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
