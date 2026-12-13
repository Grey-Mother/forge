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
  RUN_SWEEP_INTERVAL: '60000',
  RUN_REQUESTED_TIMEOUT: '900000',
  RUN_RUNNING_TIMEOUT: '3600000',
  RUN_MERGE_TIMEOUT: '300000',
  GITHUB_APP_ID: '1',
  GITHUB_ORG: 'forge-local',
  GITHUB_APP_PRIVATE_KEY: 'local-placeholder-not-a-key',
  GITHUB_API_URL: 'http://localhost:4501',
  GITHUB_WEBHOOK_SECRET: 'local-webhook-secret',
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

  it.each([
    { name: 'unset', secret: undefined },
    { name: 'empty', secret: '' },
  ])('should load with the GitHub webhook secret $name, as unset', async function ({ secret }) {
    await expect(loadEnv({ GITHUB_WEBHOOK_SECRET: secret })).resolves.toMatchObject({
      GITHUB_WEBHOOK_SECRET: undefined,
    });
  });

  it.each([
    {
      name: 'an http GITHUB_API_URL locally',
      overrides: { GITHUB_API_URL: 'http://localhost:4501' },
    },
    {
      name: 'an https GITHUB_API_URL outside local',
      overrides: { CLUSTER: 'production', GITHUB_API_URL: 'https://api.github.com' },
    },
  ])('should accept $name', async function ({ overrides }) {
    await expect(loadEnv(overrides)).resolves.toMatchObject(overrides);
  });

  it('should accept RUN_MERGE_TIMEOUT at its lower bound', async function () {
    await expect(loadEnv({ RUN_MERGE_TIMEOUT: '60000' })).resolves.toMatchObject({
      RUN_MERGE_TIMEOUT: 60_000,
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

  it.each([
    {
      name: 'a missing KAFKA_STATION_REQUESTED_TOPIC',
      overrides: { KAFKA_STATION_REQUESTED_TOPIC: undefined },
    },
    { name: 'a missing KAFKA_ACKS', overrides: { KAFKA_ACKS: undefined } },
    { name: 'a missing TICKET_KEY_PREFIX', overrides: { TICKET_KEY_PREFIX: undefined } },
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
    { name: 'a missing RUN_MERGE_TIMEOUT', overrides: { RUN_MERGE_TIMEOUT: undefined } },
    { name: 'a RUN_MERGE_TIMEOUT under a minute', overrides: { RUN_MERGE_TIMEOUT: '59999' } },
    {
      name: 'a RUN_MERGE_TIMEOUT over the timer limit',
      overrides: { RUN_MERGE_TIMEOUT: '2147483648' },
    },
    { name: 'a missing GITHUB_APP_ID', overrides: { GITHUB_APP_ID: undefined } },
    { name: 'a missing GITHUB_ORG', overrides: { GITHUB_ORG: undefined } },
    { name: 'a missing GITHUB_APP_PRIVATE_KEY', overrides: { GITHUB_APP_PRIVATE_KEY: undefined } },
    { name: 'a missing GITHUB_API_URL', overrides: { GITHUB_API_URL: undefined } },
    { name: 'a GITHUB_API_URL that is not a URL', overrides: { GITHUB_API_URL: 'api.github' } },
    {
      name: 'an http GITHUB_API_URL outside local',
      overrides: { CLUSTER: 'staging', GITHUB_API_URL: 'http://api.github.com' },
    },
    { name: 'a KAFKA_ACKS that is not a number', overrides: { KAFKA_ACKS: 'all' } },
    { name: 'a KAFKA_ACKS that Kafka does not support', overrides: { KAFKA_ACKS: '2' } },
    { name: 'KAFKA_ACKS=0, which confirms nothing', overrides: { KAFKA_ACKS: '0' } },
  ])('should exit with code 1 on $name', async function ({ overrides }) {
    await expect(loadEnv(overrides)).rejects.toBe(exitError);

    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
