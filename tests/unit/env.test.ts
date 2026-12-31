import { invalidReport, missingReport } from '../utils/envalid';
import { vi } from 'vitest';

// No .env on disk: every value comes from the stubs below.
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));

describe('When loading the environment', function () {
  const exitError: Error = new Error('process.exit');
  const required: Record<string, string> = {
    DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/forge',
    KAFKA_HOST: 'localhost:9092',
    GITHUB_APP_ID: '1',
    GITHUB_ORG: 'forge-local',
    GITHUB_APP_PRIVATE_KEY: 'local-placeholder-not-a-key',
    PIPELINE_CONFIG_PATH: '/etc/forge/pipeline.yaml',
    PUBLIC_URL: 'https://forge.example.com',
    OIDC_CLIENT_ID: 'client-id',
    OIDC_CLIENT_SECRET: 'client-secret',
    ADMIN_EMAILS: 'maya@example.com',
  };

  const optional: Record<string, undefined> = {
    CLUSTER: undefined,
    LOG_LEVEL: undefined,
    APP_NAME: undefined,
    PORT: undefined,
    HTTP_TIMEOUT: undefined,
    SERVER_KEEP_ALIVE_TIMEOUT: undefined,
    SERVER_SHUTDOWN_TIMEOUT: undefined,
    SERVER_SHUTDOWN_DELAY: undefined,
    EXIT_ON_PROCESS_ERROR: undefined,
    DATABASE_STATEMENT_TIMEOUT: undefined,
    RUN_QUEUE: undefined,
    CONTROLLER_TOKEN: undefined,
    KAFKA_ACKS: undefined,
    KAFKA_STATION_REQUESTED_TOPIC: undefined,
    TICKET_KEY_PREFIX: undefined,
    RUN_SWEEP_INTERVAL: undefined,
    RUN_REQUESTED_TIMEOUT: undefined,
    RUN_RUNNING_TIMEOUT: undefined,
    RUN_MERGE_TIMEOUT: undefined,
    RUN_EVENTS_TTL_DAYS: undefined,
    CHECKS_MAX_ROUNDS: undefined,
    CHECKS_TIMEOUT: undefined,
    CHECKS_GRACE: undefined,
    CONFLICTS_MAX_ROUNDS: undefined,
    REVIEW_MAX_ROUNDS: undefined,
    GITHUB_API_URL: undefined,
    GITHUB_WEBHOOK_SECRET: undefined,
    GITHUB_APPS_DIR: undefined,
    SLACK_CHANNEL: undefined,
    SLACK_BOT_TOKEN: undefined,
    SLACK_API_URL: undefined,
    DAILY_REPORT_ENABLED: undefined,
    DAILY_REPORT_DAYS: undefined,
    DAILY_REPORT_TIME: undefined,
    DAILY_REPORT_TIME_ZONE: undefined,
    LLM_BASE_URL: undefined,
    LLM_API_KEY: undefined,
    LLM_TIMEOUT: undefined,
    BUDGET_MONTHLY_USD: undefined,
    BUDGET_TICKET_CAP_USD: undefined,
    AI_CREDENTIALS_KEY: undefined,
    OIDC_ISSUER_URL: undefined,
    AUTH_DISABLED: undefined,
  };

  const valid: Record<string, string> = {
    ...required,
    CLUSTER: 'local',
    LOG_LEVEL: 'debug',
    APP_NAME: 'forge',
    PORT: '4500',
    HTTP_TIMEOUT: '30000',
    SERVER_KEEP_ALIVE_TIMEOUT: '60000',
    SERVER_SHUTDOWN_TIMEOUT: '1',
    SERVER_SHUTDOWN_DELAY: '1',
    EXIT_ON_PROCESS_ERROR: 'false',
    DATABASE_STATEMENT_TIMEOUT: '10000',
    KAFKA_ACKS: '1',
    KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested',
    TICKET_KEY_PREFIX: 'GM',
    RUN_SWEEP_INTERVAL: '60000',
    RUN_REQUESTED_TIMEOUT: '900000',
    RUN_RUNNING_TIMEOUT: '3600000',
    RUN_MERGE_TIMEOUT: '300000',
    RUN_EVENTS_TTL_DAYS: '7',
    CHECKS_MAX_ROUNDS: '2',
    CHECKS_TIMEOUT: '3600000',
    CHECKS_GRACE: '120000',
    CONFLICTS_MAX_ROUNDS: '2',
    REVIEW_MAX_ROUNDS: '2',
    GITHUB_API_URL: 'http://localhost:4501',
    GITHUB_WEBHOOK_SECRET: 'local-webhook-secret',
    BUDGET_MONTHLY_USD: '500',
    BUDGET_TICKET_CAP_USD: '25.5',
    PIPELINE_CONFIG_PATH: 'chart/forge/pipeline.yaml',
    OIDC_ISSUER_URL: 'http://localhost:4502',
    AUTH_DISABLED: 'false',
  };

  const defaults: Record<string, unknown> = {
    ...required,
    CLUSTER: 'production',
    LOG_LEVEL: 'info',
    APP_NAME: 'forge',
    PORT: 3000,
    HTTP_TIMEOUT: 30_000,
    SERVER_KEEP_ALIVE_TIMEOUT: 60_000,
    SERVER_SHUTDOWN_TIMEOUT: 30_000,
    SERVER_SHUTDOWN_DELAY: 5_000,
    EXIT_ON_PROCESS_ERROR: false,
    DATABASE_STATEMENT_TIMEOUT: 10_000,
    RUN_QUEUE: 'kafka',
    CONTROLLER_TOKEN: undefined,
    KAFKA_ACKS: 1,
    KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested',
    TICKET_KEY_PREFIX: 'GM',
    RUN_SWEEP_INTERVAL: 60_000,
    RUN_REQUESTED_TIMEOUT: 900_000,
    RUN_RUNNING_TIMEOUT: 3_600_000,
    RUN_MERGE_TIMEOUT: 300_000,
    RUN_EVENTS_TTL_DAYS: 7,
    CHECKS_MAX_ROUNDS: 2,
    CHECKS_TIMEOUT: 3_600_000,
    CHECKS_GRACE: 120_000,
    CONFLICTS_MAX_ROUNDS: 2,
    REVIEW_MAX_ROUNDS: 2,
    GITHUB_API_URL: 'https://api.github.com',
    GITHUB_WEBHOOK_SECRET: undefined,
    GITHUB_APPS_DIR: undefined,
    BUDGET_MONTHLY_USD: undefined,
    BUDGET_TICKET_CAP_USD: undefined,
    AI_CREDENTIALS_KEY: undefined,
    SLACK_CHANNEL: undefined,
    SLACK_BOT_TOKEN: undefined,
    SLACK_API_URL: 'https://slack.com/api',
    DAILY_REPORT_ENABLED: false,
    DAILY_REPORT_DAYS: ['sun', 'mon', 'tue', 'wed', 'thu'],
    DAILY_REPORT_TIME: '17:00',
    DAILY_REPORT_TIME_ZONE: 'Asia/Jerusalem',
    LLM_BASE_URL: 'http://litellm.litellm.svc:4000/v1',
    LLM_API_KEY: undefined,
    LLM_TIMEOUT: 10_000,
    ADMIN_EMAILS: ['maya@example.com'],
    OIDC_ISSUER_URL: 'https://accounts.google.com',
    AUTH_DISABLED: false,
  };

  // NOTE: every setting is stubbed, so a value from the shell's environment never leaks in
  async function loadEnv(
    overrides: Record<string, string | undefined>,
    base: Record<string, string> = valid,
  ): Promise<Record<string, unknown>> {
    vi.resetModules();

    Object.entries({ ...optional, ...base, ...overrides }).forEach(([key, value]): void => {
      vi.stubEnv(key, value);
    });

    // importActual: a dynamic import() of a relative path needs a file extension under nodenext.
    const { env }: { env: Record<string, unknown> } = await vi.importActual<{
      env: Record<string, unknown>;
    }>('../../src/helpers/env');

    const loaded: Record<string, unknown> = { ...env };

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

  it('should load with only the required settings and apply the defaults', async function () {
    const loading: Promise<Record<string, unknown>> = loadEnv({}, required);

    await expect(loading).resolves.toStrictEqual(defaults);
  });

  it.each([
    { name: 'DATABASE_URL' },
    { name: 'KAFKA_HOST' },
    { name: 'GITHUB_APP_ID' },
    { name: 'GITHUB_ORG' },
    { name: 'GITHUB_APP_PRIVATE_KEY' },
    { name: 'PIPELINE_CONFIG_PATH' },
    { name: 'PUBLIC_URL' },
    { name: 'OIDC_CLIENT_ID' },
    { name: 'OIDC_CLIENT_SECRET' },
    { name: 'ADMIN_EMAILS' },
  ])('should exit with a report naming $name when it is missing', async function ({ name }) {
    const report: string = missingReport(name);
    const loading: Promise<Record<string, unknown>> = loadEnv({ [name]: undefined }, required);

    await expect(loading).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it('should load without KAFKA_HOST when the controller polls', async function () {
    const token: string = 'c'.repeat(32);
    const overrides: Record<string, string | undefined> = {
      RUN_QUEUE: 'poll',
      CONTROLLER_TOKEN: token,
      KAFKA_HOST: undefined,
    };

    await expect(loadEnv(overrides, required)).resolves.toMatchObject({
      RUN_QUEUE: 'poll',
      CONTROLLER_TOKEN: token,
      KAFKA_HOST: '',
    });
  });

  it.each([
    { name: 'missing', token: undefined },
    { name: 'empty', token: '' },
    { name: 'blank', token: ' ' },
  ])(
    'should exit with a report naming CONTROLLER_TOKEN when it is $name with poll',
    async function ({ token }) {
      const report: string = missingReport('CONTROLLER_TOKEN');
      const loading: Promise<Record<string, unknown>> = loadEnv(
        { RUN_QUEUE: 'poll', CONTROLLER_TOKEN: token },
        required,
      );

      await expect(loading).rejects.toBe(exitError);

      expect(console.error).toHaveBeenCalledWith(report);
      expect(process.exit).toHaveBeenCalledWith(1);
    },
  );

  it.each([{ queue: 'poll' }, { queue: 'kafka' }])(
    'should exit without repeating a CONTROLLER_TOKEN of 31 characters with $queue',
    async function ({ queue }) {
      const report: string = invalidReport('CONTROLLER_TOKEN', 'Expected at least 32 characters');
      const loading: Promise<Record<string, unknown>> = loadEnv(
        { RUN_QUEUE: queue, CONTROLLER_TOKEN: 'c'.repeat(31) },
        required,
      );

      await expect(loading).rejects.toBe(exitError);

      expect(console.error).toHaveBeenCalledWith(report);
      expect(process.exit).toHaveBeenCalledWith(1);
    },
  );

  // NOTE: what the chart sets with kafka
  it('should load with an empty CONTROLLER_TOKEN with kafka', async function () {
    const loading: Promise<Record<string, unknown>> = loadEnv(
      { RUN_QUEUE: 'kafka', CONTROLLER_TOKEN: '' },
      required,
    );

    await expect(loading).resolves.toMatchObject({
      RUN_QUEUE: 'kafka',
      CONTROLLER_TOKEN: undefined,
    });
  });

  it('should exit with a report naming RUN_QUEUE when there is no such queue', async function () {
    const report: string = invalidReport('RUN_QUEUE', 'Value "redis" not in choices [kafka,poll]');

    await expect(loadEnv({ RUN_QUEUE: 'redis' })).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it('should exit with a report naming LOG_LEVEL when pino has no such level', async function () {
    const report: string = invalidReport(
      'LOG_LEVEL',
      'Value "verbose" not in choices [trace,debug,info,warn,error,fatal,silent]',
    );

    const loading: Promise<Record<string, unknown>> = loadEnv({ LOG_LEVEL: 'verbose' });

    await expect(loading).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  it.each(['gm', 'G', 'GM2'])(
    'should not load with %j as the ticket key prefix',
    async function (prefix) {
      await expect(loadEnv({ TICKET_KEY_PREFIX: prefix })).rejects.toBe(exitError);
    },
  );

  it('should load when every variable is valid', async function () {
    const expected = {
      KAFKA_ACKS: 1,
      KAFKA_STATION_REQUESTED_TOPIC: 'forge.station.requested',
      TICKET_KEY_PREFIX: 'GM',
      RUN_SWEEP_INTERVAL: 60_000,
      RUN_REQUESTED_TIMEOUT: 900_000,
      RUN_RUNNING_TIMEOUT: 3_600_000,
      BUDGET_MONTHLY_USD: 500,
      BUDGET_TICKET_CAP_USD: 25.5,
    };

    await expect(loadEnv({})).resolves.toMatchObject(expected);
  });

  it.each([
    { name: 'unset', monthly: undefined, cap: undefined, expected: undefined },
    { name: 'empty', monthly: '', cap: '', expected: undefined },
    { name: '0', monthly: '0', cap: '0', expected: 0 },
    { name: 'as Helm renders a large number', monthly: '1e+06', cap: '1e+06', expected: 1_000_000 },
    { name: 'with no leading digit', monthly: '.5', cap: '.5', expected: 0.5 },
  ])(
    'should load the budget limits $name as $expected',
    async function ({ monthly, cap, expected }) {
      const overrides: Record<string, string | undefined> = {
        BUDGET_MONTHLY_USD: monthly,
        BUDGET_TICKET_CAP_USD: cap,
      };

      await expect(loadEnv(overrides)).resolves.toMatchObject({
        BUDGET_MONTHLY_USD: expected,
        BUDGET_TICKET_CAP_USD: expected,
      });
    },
  );

  it.each([
    { name: 'off', rounds: 0 },
    { name: 'at the most', rounds: 10 },
  ])('should accept CONFLICTS_MAX_ROUNDS $name', async function ({ rounds }) {
    const CONFLICTS_MAX_ROUNDS: string = String(rounds);

    await expect(loadEnv({ CONFLICTS_MAX_ROUNDS })).resolves.toMatchObject({
      CONFLICTS_MAX_ROUNDS: rounds,
    });
  });

  it.each([
    { name: 'off', rounds: 0 },
    { name: 'at the most', rounds: 10 },
  ])('should accept REVIEW_MAX_ROUNDS $name', async function ({ rounds }) {
    const REVIEW_MAX_ROUNDS: string = String(rounds);

    await expect(loadEnv({ REVIEW_MAX_ROUNDS })).resolves.toMatchObject({
      REVIEW_MAX_ROUNDS: rounds,
    });
  });

  it('should load the settings of the daily report', async function () {
    const overrides: Record<string, string> = {
      DAILY_REPORT_ENABLED: 'true',
      DAILY_REPORT_DAYS: 'fri, sat',
      DAILY_REPORT_TIME: '00:05',
      DAILY_REPORT_TIME_ZONE: 'America/New_York',
    };

    await expect(loadEnv(overrides)).resolves.toMatchObject({
      DAILY_REPORT_ENABLED: true,
      DAILY_REPORT_DAYS: ['fri', 'sat'],
      DAILY_REPORT_TIME: '00:05',
      DAILY_REPORT_TIME_ZONE: 'America/New_York',
    });
  });

  it.each([
    {
      name: 'DAILY_REPORT_DAYS',
      value: ',',
      message: 'Expected days from sun,mon,tue,wed,thu,fri,sat, each once, got ","',
    },
    {
      name: 'DAILY_REPORT_DAYS',
      value: 'sun,sun',
      message: 'Expected days from sun,mon,tue,wed,thu,fri,sat, each once, got "sun,sun"',
    },
    {
      name: 'DAILY_REPORT_DAYS',
      value: 'sunday',
      message: 'Expected days from sun,mon,tue,wed,thu,fri,sat, each once, got "sunday"',
    },
    {
      name: 'DAILY_REPORT_TIME',
      value: '24:00',
      message: 'Expected a time from 00:00 to 23:59, as HH:MM, got "24:00"',
    },
    {
      name: 'DAILY_REPORT_TIME',
      value: '1020',
      message: 'Expected a time from 00:00 to 23:59, as HH:MM, got "1020"',
    },
    {
      name: 'DAILY_REPORT_TIME_ZONE',
      value: 'Israel Time',
      message: 'Invalid time zone specified: Israel Time',
    },
  ])('should exit on $name $value', async function ({ name, value, message }) {
    const report: string = invalidReport(name, message);

    await expect(loadEnv({ [name]: value })).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
    expect(process.exit).toHaveBeenCalledWith(1);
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

  it("should load without the one App of GITHUB_APP_ID when GITHUB_APPS_DIR holds every organization's", async function () {
    const overrides: Record<string, string | undefined> = {
      GITHUB_APPS_DIR: '/etc/forge/github',
      GITHUB_APP_ID: undefined,
      GITHUB_APP_PRIVATE_KEY: undefined,
    };

    await expect(loadEnv(overrides)).resolves.toMatchObject({
      GITHUB_APPS_DIR: '/etc/forge/github',
      GITHUB_ORG: 'forge-local',
      GITHUB_APP_ID: '',
      GITHUB_APP_PRIVATE_KEY: '',
    });
  });

  it('should still need GITHUB_ORG, the default organization, with GITHUB_APPS_DIR', async function () {
    const report: string = missingReport('GITHUB_ORG');
    const loading: Promise<Record<string, unknown>> = loadEnv(
      { GITHUB_APPS_DIR: '/etc/forge/github', GITHUB_ORG: undefined },
      required,
    );

    await expect(loading).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(report);
  });

  it('should need the one App again while GITHUB_APPS_DIR is empty', async function () {
    const loading: Promise<Record<string, unknown>> = loadEnv(
      { GITHUB_APPS_DIR: '', GITHUB_APP_ID: undefined },
      required,
    );

    await expect(loading).rejects.toBe(exitError);

    expect(console.error).toHaveBeenCalledWith(missingReport('GITHUB_APP_ID'));
  });

  it.each([
    { name: 'unset', secret: undefined },
    { name: 'empty', secret: '' },
  ])('should load with the GitHub webhook secret $name, as unset', async function ({ secret }) {
    await expect(loadEnv({ GITHUB_WEBHOOK_SECRET: secret })).resolves.toMatchObject({
      GITHUB_WEBHOOK_SECRET: undefined,
    });
  });

  it('should load outside local with an LLM gateway over plain http, and an empty key as unset', async function () {
    const overrides: Record<string, string> = {
      LLM_BASE_URL: 'http://gateway.example.svc:4000/v1',
      LLM_API_KEY: '',
      LLM_TIMEOUT: '1000',
    };

    await expect(loadEnv(overrides, required)).resolves.toMatchObject({
      LLM_BASE_URL: 'http://gateway.example.svc:4000/v1',
      LLM_API_KEY: undefined,
      LLM_TIMEOUT: 1_000,
    });
  });

  it.each([
    { name: 'empty', url: '' },
    { name: 'blank', url: ' ' },
  ])('should load without a gateway when LLM_BASE_URL is $name', async function ({ url }) {
    const key: string = 'a1'.repeat(32);
    const overrides: Record<string, string> = { LLM_BASE_URL: url, AI_CREDENTIALS_KEY: key };

    await expect(loadEnv(overrides, required)).resolves.toMatchObject({
      LLM_BASE_URL: '',
      AI_CREDENTIALS_KEY: key,
    });
  });

  it.each([
    { name: 'missing', key: undefined },
    { name: 'empty', key: '' },
  ])(
    'should exit with a report naming AI_CREDENTIALS_KEY when it is $name without a gateway',
    async function ({ key }) {
      const report: string = missingReport('AI_CREDENTIALS_KEY');
      const loading: Promise<Record<string, unknown>> = loadEnv(
        { LLM_BASE_URL: '', AI_CREDENTIALS_KEY: key },
        required,
      );

      await expect(loading).rejects.toBe(exitError);

      expect(console.error).toHaveBeenCalledWith(report);
      expect(process.exit).toHaveBeenCalledWith(1);
    },
  );

  it.each([
    { name: 'unset', key: undefined, expected: undefined },
    { name: 'empty', key: '', expected: undefined },
    { name: '64 hex characters', key: 'a1'.repeat(32), expected: 'a1'.repeat(32) },
  ])('should load with the AI credentials key $name', async function ({ key, expected }) {
    await expect(loadEnv({ AI_CREDENTIALS_KEY: key })).resolves.toMatchObject({
      AI_CREDENTIALS_KEY: expected,
    });
  });

  it.each([
    { name: 'too short', key: 'a1'.repeat(31) },
    { name: 'too long', key: 'a1'.repeat(33) },
    { name: 'not hex', key: 'z1'.repeat(32) },
  ])(
    'should exit on an AI credentials key that is $name, without printing it',
    async function ({ key }) {
      const report: string = invalidReport(
        'AI_CREDENTIALS_KEY',
        'Expected 64 hex characters, as `openssl rand -hex 32` prints',
      );

      await expect(loadEnv({ AI_CREDENTIALS_KEY: key })).rejects.toBe(exitError);

      const printed: string = vi.mocked(console.error).mock.calls.flat().join();

      expect(console.error).toHaveBeenCalledWith(report);
      expect(printed).not.toContain(key);
      expect(process.exit).toHaveBeenCalledWith(1);
    },
  );

  it.each([
    {
      name: 'an http GITHUB_API_URL locally',
      overrides: { GITHUB_API_URL: 'http://localhost:4501' },
    },
    {
      name: 'an https GITHUB_API_URL outside local',
      overrides: {
        CLUSTER: 'production',
        GITHUB_API_URL: 'https://api.github.com',
        OIDC_ISSUER_URL: 'https://accounts.google.com',
      },
    },
  ])('should accept $name', async function ({ overrides }) {
    await expect(loadEnv(overrides)).resolves.toMatchObject(overrides);
  });

  it('should load locally without the sign-in settings when AUTH_DISABLED is true', async function () {
    const unset: Record<string, undefined> = {
      PUBLIC_URL: undefined,
      OIDC_CLIENT_ID: undefined,
      OIDC_CLIENT_SECRET: undefined,
      ADMIN_EMAILS: undefined,
    };

    await expect(loadEnv({ ...unset, AUTH_DISABLED: 'true' })).resolves.toMatchObject({
      AUTH_DISABLED: true,
      ADMIN_EMAILS: [],
    });
  });

  it('should read ADMIN_EMAILS in lower case, and PUBLIC_URL without its path', async function () {
    const overrides: Record<string, string> = {
      ADMIN_EMAILS: ' Maya@Example.com, noa@example.com,',
      PUBLIC_URL: 'https://forge.example.com/board/',
    };

    await expect(loadEnv(overrides)).resolves.toMatchObject({
      ADMIN_EMAILS: ['maya@example.com', 'noa@example.com'],
      PUBLIC_URL: 'https://forge.example.com',
    });
  });

  it('should accept RUN_MERGE_TIMEOUT at its lower bound', async function () {
    await expect(loadEnv({ RUN_MERGE_TIMEOUT: '60000' })).resolves.toMatchObject({
      RUN_MERGE_TIMEOUT: 60_000,
    });
  });

  it.each([{ days: 1 }, { days: 365 }])(
    'should accept RUN_EVENTS_TTL_DAYS=$days',
    async function ({ days }) {
      await expect(loadEnv({ RUN_EVENTS_TTL_DAYS: String(days) })).resolves.toMatchObject({
        RUN_EVENTS_TTL_DAYS: days,
      });
    },
  );

  it.each([-1, 1])('should accept KAFKA_ACKS=%d', async function (acks) {
    await expect(loadEnv({ KAFKA_ACKS: String(acks) })).resolves.toMatchObject({
      KAFKA_ACKS: acks,
    });
  });

  it.each([
    { cluster: 'local', interval: 500 },
    { cluster: 'production', interval: 1_000 },
  ])(
    'should accept RUN_SWEEP_INTERVAL=$interval, the lowest when CLUSTER is $cluster',
    async function ({ cluster, interval }) {
      const sweep: string = String(interval);
      const loading: Promise<Record<string, unknown>> = loadEnv(
        { CLUSTER: cluster, RUN_SWEEP_INTERVAL: sweep },
        required,
      );

      await expect(loading).resolves.toMatchObject({ RUN_SWEEP_INTERVAL: interval });
    },
  );

  it.each([
    { cluster: 'local', interval: '499', min: 500 },
    { cluster: 'production', interval: '999', min: 1_000 },
    { cluster: undefined, interval: '999', min: 1_000 },
  ])(
    'should refuse RUN_SWEEP_INTERVAL=$interval when CLUSTER is $cluster',
    async function ({ cluster, interval, min }) {
      const report: string = invalidReport(
        'RUN_SWEEP_INTERVAL',
        `Expected between ${min} and 2147483647, got "${interval}"`,
      );

      const loading: Promise<Record<string, unknown>> = loadEnv(
        { CLUSTER: cluster, RUN_SWEEP_INTERVAL: interval },
        required,
      );

      await expect(loading).rejects.toBe(exitError);

      expect(console.error).toHaveBeenCalledWith(report);
      expect(process.exit).toHaveBeenCalledWith(1);
    },
  );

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
      name: 'a RUN_RUNNING_TIMEOUT that is not a whole number',
      overrides: { RUN_RUNNING_TIMEOUT: '1.5' },
    },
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
    { name: 'a RUN_MERGE_TIMEOUT under a minute', overrides: { RUN_MERGE_TIMEOUT: '59999' } },
    {
      name: 'a RUN_MERGE_TIMEOUT over the timer limit',
      overrides: { RUN_MERGE_TIMEOUT: '2147483648' },
    },
    { name: 'a RUN_EVENTS_TTL_DAYS under a day', overrides: { RUN_EVENTS_TTL_DAYS: '0' } },
    { name: 'a RUN_EVENTS_TTL_DAYS over a year', overrides: { RUN_EVENTS_TTL_DAYS: '366' } },
    { name: 'a RUN_EVENTS_TTL_DAYS of half a day', overrides: { RUN_EVENTS_TTL_DAYS: '1.5' } },
    { name: 'more than 10 CHECKS_MAX_ROUNDS', overrides: { CHECKS_MAX_ROUNDS: '11' } },
    { name: 'more than 10 CONFLICTS_MAX_ROUNDS', overrides: { CONFLICTS_MAX_ROUNDS: '11' } },
    { name: 'a negative CONFLICTS_MAX_ROUNDS', overrides: { CONFLICTS_MAX_ROUNDS: '-1' } },
    { name: 'more than 10 REVIEW_MAX_ROUNDS', overrides: { REVIEW_MAX_ROUNDS: '11' } },
    { name: 'a negative REVIEW_MAX_ROUNDS', overrides: { REVIEW_MAX_ROUNDS: '-1' } },
    { name: 'a REVIEW_MAX_ROUNDS that is no number', overrides: { REVIEW_MAX_ROUNDS: 'two' } },
    { name: 'an LLM_TIMEOUT under 1s', overrides: { LLM_TIMEOUT: '999' } },
    { name: 'an LLM_BASE_URL that is not a URL', overrides: { LLM_BASE_URL: 'litellm' } },
    { name: 'an empty DATABASE_URL', overrides: { DATABASE_URL: '' } },
    { name: 'a GITHUB_ORG with a slash', overrides: { GITHUB_ORG: 'grey-mother/forge' } },
    { name: 'a GITHUB_ORG with an underscore', overrides: { GITHUB_ORG: 'grey_mother' } },
    { name: 'a GITHUB_ORG that ends with a dash', overrides: { GITHUB_ORG: 'grey-' } },
    { name: 'a GITHUB_ORG over 39 characters', overrides: { GITHUB_ORG: 'a'.repeat(40) } },
    { name: 'a GITHUB_API_URL that is not a URL', overrides: { GITHUB_API_URL: 'api.github' } },
    {
      name: 'an http GITHUB_API_URL outside local',
      overrides: { CLUSTER: 'staging', GITHUB_API_URL: 'http://api.github.com' },
    },
    {
      name: 'an http GITHUB_API_URL at the default CLUSTER',
      overrides: { CLUSTER: undefined, GITHUB_API_URL: 'http://api.github.com' },
    },
    {
      name: 'AUTH_DISABLED outside local',
      overrides: {
        CLUSTER: 'production',
        GITHUB_API_URL: 'https://api.github.com',
        OIDC_ISSUER_URL: 'https://accounts.google.com',
        AUTH_DISABLED: 'true',
      },
    },
    { name: 'an AUTH_DISABLED that is not true or false', overrides: { AUTH_DISABLED: '1' } },
    {
      name: 'an http PUBLIC_URL outside local',
      overrides: {
        CLUSTER: 'production',
        GITHUB_API_URL: 'https://api.github.com',
        OIDC_ISSUER_URL: 'https://accounts.google.com',
        PUBLIC_URL: 'http://forge.example.com',
      },
    },
    { name: 'ADMIN_EMAILS with no email', overrides: { ADMIN_EMAILS: ' , ' } },
    { name: 'ADMIN_EMAILS with something else', overrides: { ADMIN_EMAILS: 'maya' } },
    { name: 'a KAFKA_ACKS that is not a number', overrides: { KAFKA_ACKS: 'all' } },
    { name: 'a KAFKA_ACKS that Kafka does not support', overrides: { KAFKA_ACKS: '2' } },
    { name: 'KAFKA_ACKS=0, which confirms nothing', overrides: { KAFKA_ACKS: '0' } },
    { name: 'a negative BUDGET_MONTHLY_USD', overrides: { BUDGET_MONTHLY_USD: '-1' } },
    { name: 'a BUDGET_MONTHLY_USD that is not a number', overrides: { BUDGET_MONTHLY_USD: 'ten' } },
    { name: 'a SLACK_CHANNEL with its #', overrides: { SLACK_CHANNEL: '#deploys' } },
    { name: 'a negative BUDGET_TICKET_CAP_USD', overrides: { BUDGET_TICKET_CAP_USD: '-0.5' } },
    {
      name: 'a BUDGET_TICKET_CAP_USD that is not finite',
      overrides: { BUDGET_TICKET_CAP_USD: 'Infinity' },
    },
    {
      name: 'a BUDGET_TICKET_CAP_USD that is not a number',
      overrides: { BUDGET_TICKET_CAP_USD: 'ten' },
    },
    { name: 'a hex BUDGET_MONTHLY_USD', overrides: { BUDGET_MONTHLY_USD: '0x500' } },
    { name: 'a binary BUDGET_MONTHLY_USD', overrides: { BUDGET_MONTHLY_USD: '0b101' } },
    { name: 'an octal BUDGET_TICKET_CAP_USD', overrides: { BUDGET_TICKET_CAP_USD: '0o7' } },
  ])('should exit with code 1 on $name', async function ({ overrides }) {
    await expect(loadEnv(overrides)).rejects.toBe(exitError);

    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
