import { cleanEnv, str, num, bool, makeValidator, RequiredValidatorSpec } from 'envalid';
import { Common } from './constants';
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

// Single source of truth: the typed `env` object is inferred from these validators — no separate
// type to keep in sync. A missing/invalid value fails fast at import (envalid prints a report + exits).
// NOTE: a setting without a default is required; the defaults match the Helm chart's values
const env = cleanEnv(process.env, {
  CLUSTER: str({ default: 'production' }),
  LOG_LEVEL: str({ default: 'info' }),
  APP_NAME: str({ default: 'forge' }),
  PORT: int({ default: 3000 }),
  HTTP_TIMEOUT: num({ default: 30_000 }),
  SERVER_KEEP_ALIVE_TIMEOUT: int({ default: 60_000 }),
  SERVER_SHUTDOWN_TIMEOUT: int({ default: 30_000 }),
  SERVER_SHUTDOWN_DELAY: int({ default: 5_000 }),
  EXIT_ON_PROCESS_ERROR: bool({ default: false }),
  DATABASE_URL: str(),
  DATABASE_STATEMENT_TIMEOUT: int({ default: 10_000 }),
  KAFKA_HOST: str(),
  // 0 is rejected: the broker confirms nothing, so a lost send would look like a success.
  KAFKA_ACKS: num({ choices: [-1, 1], default: 1 }),
  KAFKA_STATION_REQUESTED_TOPIC: str({ default: 'forge.station.requested' }),
  TICKET_KEY_PREFIX: str({ default: 'GM' }),
  // How often the timeout sweep looks for stuck runs (ms). Node runs a longer timer after 1 ms.
  RUN_SWEEP_INTERVAL: intBetween(1_000, Common.MAX_TIMER_DELAY, 60_000),
  // A run still requested this long after it was created is failed (ms).
  RUN_REQUESTED_TIMEOUT: intBetween(60_000, Common.MAX_TIMER_DELAY, 900_000),
  // A run still running this long after it started is failed (ms). At least the Job's 55-minute
  // deadline, or the sweep would fail runs the pod is still working on.
  RUN_RUNNING_TIMEOUT: intBetween(3_300_000, Common.MAX_TIMER_DELAY, 3_600_000),
  // NOTE: at least a minute, so the sweep never merges again a ticket whose merge is still going
  RUN_MERGE_TIMEOUT: intBetween(60_000, Common.MAX_TIMER_DELAY, 300_000),
  GITHUB_APP_ID: str(),
  GITHUB_ORG: str(),
  GITHUB_APP_PRIVATE_KEY: str(),
  GITHUB_API_URL: githubApiUrl({ default: 'https://api.github.com' }),
  // NOTE: optional, so an upgrade without the webhook-secret key starts; unset, the hook answers 401
  GITHUB_WEBHOOK_SECRET: str({ default: undefined }),
});

export { env };
