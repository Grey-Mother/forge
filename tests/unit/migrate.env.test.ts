import { MigrateEnv } from '../../src/integrations/postgres/postgres.types';
import { invalidReport, missingReport } from '../utils/envalid';
import { vi } from 'vitest';

// NOTE: no .env on disk: every value comes from the stubs below
vi.mock('dotenv', (): object => ({ default: { config: vi.fn() } }));

describe('When loading the migration environment', function () {
  let exitError: Error;
  let databaseUrl: string;

  // NOTE: both settings are stubbed, so a value from the shell's environment never leaks in
  async function loadMigrateEnv(
    overrides: Record<string, string | undefined>,
  ): Promise<Record<string, unknown>> {
    vi.resetModules();

    Object.entries({ DATABASE_URL: undefined, LOG_LEVEL: undefined, ...overrides }).forEach(
      ([key, value]): void => {
        vi.stubEnv(key, value);
      },
    );

    const { migrateEnv }: { migrateEnv: MigrateEnv } = await vi.importActual<{
      migrateEnv: MigrateEnv;
    }>('../../src/integrations/postgres/migrate.env');

    const loaded: Record<string, unknown> = { ...migrateEnv };

    return loaded;
  }

  beforeEach(function () {
    exitError = new Error('process.exit');
    databaseUrl = 'postgres://postgres:postgres@localhost:5432/forge';
    // NOTE: envalid reports to console.error and then exits the process
    vi.spyOn(console, 'error').mockImplementation((): void => {});
    vi.spyOn(process, 'exit').mockImplementation((): never => {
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
    const report: string = missingReport('DATABASE_URL');
    const loading: Promise<Record<string, unknown>> = loadMigrateEnv({});

    await expect(loading).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it('should exit with a report naming LOG_LEVEL when pino has no such level', async function () {
    const report: string = invalidReport(
      'LOG_LEVEL',
      'Value "verbose" not in choices [trace,debug,info,warn,error,fatal,silent]',
    );

    const loading: Promise<Record<string, unknown>> = loadMigrateEnv({
      DATABASE_URL: databaseUrl,
      LOG_LEVEL: 'verbose',
    });

    await expect(loading).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
