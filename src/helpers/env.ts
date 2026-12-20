import { RequiredValidatorSpec, makeValidator, cleanEnv, bool, str, num } from 'envalid';
import { EnvDefaults, EnvBounds, LogLevels, Budgets, Common, Kafka } from './constants';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

function toInt(input: string): number {
  const coerced: number = Number(input);
  if (!Number.isInteger(coerced)) throw new Error(`Expected an integer, got "${input}"`);
  return coerced;
}

// NOTE: envalid's num() accepts floats; ports and timeouts must be whole numbers
const int = makeValidator<number>(toInt);

// NOTE: a delay in ms, from the setting's bound in EnvBounds up to the longest a Node timer keeps
function timerDelay(name: keyof typeof EnvBounds): RequiredValidatorSpec<number> {
  const min: number = EnvBounds[name];
  const max: number = Common.MAX_TIMER_DELAY;
  const validator: RequiredValidatorSpec<number> = makeValidator<number>(
    (input: string): number => {
      const coerced: number = toInt(input);
      if (coerced < min || coerced > max) {
        throw new Error(`Expected between ${min} and ${max}, got "${input}"`);
      }

      return coerced;
    },
  )({ default: EnvDefaults[name] });

  return validator;
}

// NOTE: a limit in US dollars, 0 or more; 0 allows no spend
const usd = makeValidator<number>((input: string): number => {
  const coerced: number = Number(input);
  if (!isUsd(input, coerced)) throw new Error(`Expected a number of 0 or more, got "${input}"`);
  return coerced;
});

// NOTE: decimal only, so Number() never reads 0x, 0b or 0o; an exponent stays, as Helm renders a large number as 1e+06
function isUsd(input: string, amount: number): boolean {
  const trimmed: string = input.trim();
  const isDecimal: boolean = Budgets.USD.test(trimmed);
  const isAmount: boolean = isDecimal && Number.isFinite(amount) && isNotNegative(amount);

  return isAmount;
}

function isNotNegative(amount: number): boolean {
  const isNotBelow: boolean = amount >= Budgets.MIN_USD;

  return isNotBelow;
}

function isHttps(protocol: string): boolean {
  const isSecure: boolean = protocol === Common.HTTPS_PROTOCOL;

  return isSecure;
}

function isLocal(): boolean {
  const isLocalCluster: boolean = process.env.CLUSTER === Common.CLUSTER.LOCAL;

  return isLocalCluster;
}

// NOTE: forge sends the App's tokens here, so only the local fake may be plain http
const githubApiUrl = makeValidator<string>((input: string): string => {
  const { protocol }: URL = new URL(input);

  if (!isHttps(protocol) && !isLocal()) throw new Error(`Expected an https URL, got "${input}"`);

  return input;
});

// NOTE: a setting without a default is required; the defaults match the Helm chart's values
const env = cleanEnv(process.env, {
  CLUSTER: str({ default: EnvDefaults.CLUSTER }),
  LOG_LEVEL: str({ choices: LogLevels, default: EnvDefaults.LOG_LEVEL }),
  APP_NAME: str({ default: EnvDefaults.APP_NAME }),
  PORT: int({ default: EnvDefaults.PORT }),
  HTTP_TIMEOUT: num({ default: EnvDefaults.HTTP_TIMEOUT }),
  SERVER_KEEP_ALIVE_TIMEOUT: int({ default: EnvDefaults.SERVER_KEEP_ALIVE_TIMEOUT }),
  SERVER_SHUTDOWN_TIMEOUT: int({ default: EnvDefaults.SERVER_SHUTDOWN_TIMEOUT }),
  SERVER_SHUTDOWN_DELAY: int({ default: EnvDefaults.SERVER_SHUTDOWN_DELAY }),
  EXIT_ON_PROCESS_ERROR: bool({ default: EnvDefaults.EXIT_ON_PROCESS_ERROR }),
  DATABASE_URL: str(),
  DATABASE_STATEMENT_TIMEOUT: int({ default: EnvDefaults.DATABASE_STATEMENT_TIMEOUT }),
  KAFKA_HOST: str(),
  // NOTE: 0 is rejected: the broker confirms nothing, so a lost send would look like a success
  KAFKA_ACKS: num({ choices: Kafka.ACKS_CHOICES, default: EnvDefaults.KAFKA_ACKS }),
  KAFKA_STATION_REQUESTED_TOPIC: str({ default: EnvDefaults.KAFKA_STATION_REQUESTED_TOPIC }),
  TICKET_KEY_PREFIX: str({ default: EnvDefaults.TICKET_KEY_PREFIX }),
  // NOTE: how often the timeout sweep looks for stuck runs (ms)
  RUN_SWEEP_INTERVAL: timerDelay('RUN_SWEEP_INTERVAL'),
  // NOTE: a run still requested this long after it was created is failed (ms)
  RUN_REQUESTED_TIMEOUT: timerDelay('RUN_REQUESTED_TIMEOUT'),
  // NOTE: at least the Job's 55-minute deadline, or the sweep would fail runs the pod still works on
  RUN_RUNNING_TIMEOUT: timerDelay('RUN_RUNNING_TIMEOUT'),
  // NOTE: at least a minute, so the sweep never merges again a ticket whose merge is still going
  RUN_MERGE_TIMEOUT: timerDelay('RUN_MERGE_TIMEOUT'),
  GITHUB_APP_ID: str(),
  GITHUB_ORG: str(),
  GITHUB_APP_PRIVATE_KEY: str(),
  GITHUB_API_URL: githubApiUrl({ default: EnvDefaults.GITHUB_API_URL }),
  // NOTE: optional, so an upgrade without the webhook-secret key starts; unset, the hook answers 401
  GITHUB_WEBHOOK_SECRET: str({ default: undefined }),
  // NOTE: optional: unset, a month's spend has no limit
  BUDGET_MONTHLY_USD: usd({ default: undefined }),
  // NOTE: optional: unset, a ticket's spend has no limit
  BUDGET_TICKET_CAP_USD: usd({ default: undefined }),
  // NOTE: the pipeline file, read once at boot; the chart mounts it from a ConfigMap
  PIPELINE_CONFIG_PATH: str(),
});

export { env };
