import { cleanEnv, str, num, bool, makeValidator, RequiredValidatorSpec } from 'envalid';
import { Common, EnvDefaults, LogLevels } from './constants';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

function toInt(input: string): number {
  const coerced = Number(input);
  if (!Number.isInteger(coerced)) throw new Error(`Expected an integer, got "${input}"`);
  return coerced;
}

// envalid's num() accepts floats; ports and timeouts must be whole numbers.
const int = makeValidator<number>(toInt);

// NOTE: a whole number between `min` and `max`, for values that break things when set too low or high
function intBetween(min: number, max: number, defaultValue: number): RequiredValidatorSpec<number> {
  return makeValidator<number>((input: string): number => {
    const coerced: number = toInt(input);
    if (coerced < min || coerced > max) {
      throw new Error(`Expected between ${min} and ${max}, got "${input}"`);
    }
    return coerced;
  })({ default: defaultValue });
}

// NOTE: forge sends the App's tokens here, so only the local fake may be plain http
const githubApiUrl = makeValidator<string>((input: string): string => {
  const { protocol }: URL = new URL(input);
  const isLocal: boolean = process.env.CLUSTER === Common.CLUSTER.LOCAL;

  if (protocol !== 'https:' && !isLocal) throw new Error(`Expected an https URL, got "${input}"`);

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
  // 0 is rejected: the broker confirms nothing, so a lost send would look like a success.
  KAFKA_ACKS: num({ choices: [-1, 1], default: EnvDefaults.KAFKA_ACKS }),
  KAFKA_STATION_REQUESTED_TOPIC: str({ default: EnvDefaults.KAFKA_STATION_REQUESTED_TOPIC }),
  TICKET_KEY_PREFIX: str({ default: EnvDefaults.TICKET_KEY_PREFIX }),
  // How often the timeout sweep looks for stuck runs (ms). Node runs a longer timer after 1 ms.
  RUN_SWEEP_INTERVAL: intBetween(1_000, Common.MAX_TIMER_DELAY, EnvDefaults.RUN_SWEEP_INTERVAL),
  // A run still requested this long after it was created is failed (ms).
  RUN_REQUESTED_TIMEOUT: intBetween(
    60_000,
    Common.MAX_TIMER_DELAY,
    EnvDefaults.RUN_REQUESTED_TIMEOUT,
  ),
  // A run still running this long after it started is failed (ms). At least the Job's 55-minute
  // deadline, or the sweep would fail runs the pod is still working on.
  RUN_RUNNING_TIMEOUT: intBetween(
    3_300_000,
    Common.MAX_TIMER_DELAY,
    EnvDefaults.RUN_RUNNING_TIMEOUT,
  ),
  // NOTE: at least a minute, so the sweep never merges again a ticket whose merge is still going
  RUN_MERGE_TIMEOUT: intBetween(60_000, Common.MAX_TIMER_DELAY, EnvDefaults.RUN_MERGE_TIMEOUT),
  GITHUB_APP_ID: str(),
  GITHUB_ORG: str(),
  GITHUB_APP_PRIVATE_KEY: str(),
  GITHUB_API_URL: githubApiUrl({ default: EnvDefaults.GITHUB_API_URL }),
  // NOTE: optional, so an upgrade without the webhook-secret key starts; unset, the hook answers 401
  GITHUB_WEBHOOK_SECRET: str({ default: undefined }),
});

export { env };
