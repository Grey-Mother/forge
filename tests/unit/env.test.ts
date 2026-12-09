import { vi } from 'vitest';

// No .env on disk: every value comes from the stubs below.
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

const valid: Record<string, string> = {
  CLUSTER: 'local',
  LOG_LEVEL: 'debug',
  APP_NAME: 'forge',
  PORT: '4500',
  HTTP_TIMEOUT: '30000',
  SERVER_KEEP_ALIVE_TIMEOUT: '60000',
  SERVER_SHUTDOWN_TIMEOUT: '1',
  SERVER_SHUTDOWN_DELAY: '1',
  EXIT_ON_PROCESS_ERROR: 'false',
  DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/forge',
  DATABASE_STATEMENT_TIMEOUT: '10000',
  KAFKA_HOST: 'localhost:9092',
  KAFKA_ACKS: '1',
  KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested',
  TICKET_KEY_PREFIX: 'GM',
  STATE_API_TOKEN: 'local-state-api-token',
  RUN_SWEEP_INTERVAL: '60000',
  RUN_REQUESTED_TIMEOUT: '900000',
  RUN_RUNNING_TIMEOUT: '3600000',
};

async function loadEnv(overrides: Record<string, string | undefined>): Promise<unknown> {
  vi.resetModules();

  Object.entries({ ...valid, ...overrides }).forEach(([key, value]) => vi.stubEnv(key, value));

  // importActual: a dynamic import() of a relative path needs a file extension under nodenext.
  const { env } = await vi.importActual<{ env: unknown }>('../../src/helpers/env');

  return env;
}

describe('When loading the environment', function () {
  const exitError: Error = new Error('process.exit');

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

  it('should load when every variable is valid', async function () {
    const expected = {
      KAFKA_ACKS: 1,
      KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested',
      TICKET_KEY_PREFIX: 'GM',
      STATE_API_TOKEN: 'local-state-api-token',
      RUN_SWEEP_INTERVAL: 60_000,
      RUN_REQUESTED_TIMEOUT: 900_000,
      RUN_RUNNING_TIMEOUT: 3_600_000,
    };

    await expect(loadEnv({})).resolves.toMatchObject(expected);
  });

  it('should accept the run sweep values at their lower bounds', async function () {
    const bounds = {
      RUN_SWEEP_INTERVAL: '1000',
      RUN_REQUESTED_TIMEOUT: '60000',
      RUN_RUNNING_TIMEOUT: '3300000',
    };

    await expect(loadEnv(bounds)).resolves.toMatchObject({
      RUN_SWEEP_INTERVAL: 1_000,
      RUN_REQUESTED_TIMEOUT: 60_000,
      RUN_RUNNING_TIMEOUT: 3_300_000,
    });
  });

  it.each([-1, 1])('should accept KAFKA_ACKS=%d', async function (acks) {
    await expect(loadEnv({ KAFKA_ACKS: String(acks) })).resolves.toMatchObject({
      KAFKA_ACKS: acks,
    });
  });

  it('should accept the run sweep values at their upper bounds', async function () {
    const bounds = {
      RUN_SWEEP_INTERVAL: '2147483647',
      RUN_REQUESTED_TIMEOUT: '2147483647',
      RUN_RUNNING_TIMEOUT: '2147483647',
    };

    await expect(loadEnv(bounds)).resolves.toMatchObject({
      RUN_SWEEP_INTERVAL: 2_147_483_647,
      RUN_REQUESTED_TIMEOUT: 2_147_483_647,
      RUN_RUNNING_TIMEOUT: 2_147_483_647,
    });
  });

  it('should accept a 32-character STATE_API_TOKEN outside local', async function () {
    const token: string = 'a'.repeat(32);

    await expect(loadEnv({ CLUSTER: 'staging', STATE_API_TOKEN: token })).resolves.toMatchObject({
      STATE_API_TOKEN: token,
    });
  });

  it.each([
    {
      name: 'a missing KAFKA_STATION_REQUESTED_TOPIC',
      overrides: { KAFKA_STATION_REQUESTED_TOPIC: undefined },
    },
    { name: 'a missing KAFKA_ACKS', overrides: { KAFKA_ACKS: undefined } },
    { name: 'a missing TICKET_KEY_PREFIX', overrides: { TICKET_KEY_PREFIX: undefined } },
    { name: 'a missing STATE_API_TOKEN', overrides: { STATE_API_TOKEN: undefined } },
    { name: 'a missing RUN_SWEEP_INTERVAL', overrides: { RUN_SWEEP_INTERVAL: undefined } },
    { name: 'a missing RUN_REQUESTED_TIMEOUT', overrides: { RUN_REQUESTED_TIMEOUT: undefined } },
    { name: 'a missing RUN_RUNNING_TIMEOUT', overrides: { RUN_RUNNING_TIMEOUT: undefined } },
    {
      name: 'a RUN_RUNNING_TIMEOUT that is not a whole number',
      overrides: { RUN_RUNNING_TIMEOUT: '1.5' },
    },
    { name: 'a RUN_SWEEP_INTERVAL under 1s', overrides: { RUN_SWEEP_INTERVAL: '999' } },
    {
      name: 'a RUN_SWEEP_INTERVAL Node would run every 1 ms',
      overrides: { RUN_SWEEP_INTERVAL: '2147483648' },
    },
    {
      name: 'a RUN_REQUESTED_TIMEOUT under a minute',
      overrides: { RUN_REQUESTED_TIMEOUT: '59999' },
    },
    {
      name: 'a RUN_REQUESTED_TIMEOUT over the timer limit',
      overrides: { RUN_REQUESTED_TIMEOUT: '2147483648' },
    },
    {
      name: 'a RUN_RUNNING_TIMEOUT under the Job deadline',
      overrides: { RUN_RUNNING_TIMEOUT: '3299999' },
    },
    {
      name: 'a RUN_RUNNING_TIMEOUT over the timer limit',
      overrides: { RUN_RUNNING_TIMEOUT: '2147483648' },
    },
    {
      name: 'a STATE_API_TOKEN under 32 characters outside local',
      overrides: { CLUSTER: 'production', STATE_API_TOKEN: 'a'.repeat(31) },
    },
    {
      name: 'the local STATE_API_TOKEN outside local',
      overrides: { CLUSTER: 'staging', STATE_API_TOKEN: 'local-state-api-token' },
    },
    { name: 'a KAFKA_ACKS that is not a number', overrides: { KAFKA_ACKS: 'all' } },
    { name: 'a KAFKA_ACKS that Kafka does not support', overrides: { KAFKA_ACKS: '2' } },
    { name: 'KAFKA_ACKS=0, which confirms nothing', overrides: { KAFKA_ACKS: '0' } },
  ])('should exit with code 1 on $name', async function ({ overrides }) {
    await expect(loadEnv(overrides)).rejects.toBe(exitError);

    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
