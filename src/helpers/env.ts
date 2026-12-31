import {
  EnvDefaults,
  EnvBounds,
  LogLevels,
  Budgets,
  Tickets,
  Secrets,
  Common,
  GitHub,
  Kafka,
  Auth,
} from './constants';
import { RequiredValidatorSpec, makeValidator, cleanEnv, bool, str, num, url } from 'envalid';
import { RUN_EVENTS_TTL_LIMIT, CHECKS_ROUNDS_LIMIT, Weekdays, Reports } from './constants';
import { Weekday } from '../servers/reports/reports.types';
import { LOCAL_RUN_SWEEP_INTERVAL } from './constants';
import { POLL_QUEUE, RunQueues } from './constants';
import { isHttps, isEmpty, isSent } from './utils';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

function toInt(input: string): number {
  const coerced: number = Number(input);
  if (!Number.isInteger(coerced)) throw new Error(`Expected an integer, got "${input}"`);
  return coerced;
}

// NOTE: envalid's num() accepts floats; ports and timeouts must be whole numbers
const int = makeValidator<number>(toInt);

// NOTE: a whole number; unless told, from the setting's bound in EnvBounds up to the longest delay in ms a Node timer keeps
function bounded(
  name: keyof typeof EnvBounds,
  max: number = Common.MAX_TIMER_DELAY,
  min: number = EnvBounds[name],
): RequiredValidatorSpec<number> {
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

function isLocalhost(hostname: string): boolean {
  const isThisMachine: boolean = hostname === Common.LOCALHOST;

  return isThisMachine;
}

function isEmail(text: string): boolean {
  const isValid: boolean = Auth.EMAIL.test(text);

  return isValid;
}

function isTrue(input?: string): boolean {
  const isOn: boolean = input === Common.TRUE;

  return isOn;
}

function isFalse(input: string): boolean {
  const isOff: boolean = input === Common.FALSE;

  return isOff;
}

function isLocal(): boolean {
  const isLocalCluster: boolean = process.env.CLUSTER === Common.CLUSTER.LOCAL;

  return isLocalCluster;
}

function minSweepInterval(): number {
  const min: number = isLocal() ? LOCAL_RUN_SWEEP_INTERVAL : EnvBounds.RUN_SWEEP_INTERVAL;

  return min;
}

// NOTE: forge sends secrets here, so only a local fake may be plain http
const secureUrl = makeValidator<string>((input: string): string => {
  const { protocol }: URL = new URL(input);

  if (!isHttps(protocol) && !isLocal()) throw new Error(`Expected an https URL, got "${input}"`);

  return input;
});

// NOTE: the address people open: https, so the session cookie is never sent in the clear
const publicUrl = makeValidator<string>((input: string): string => {
  const { protocol, hostname, origin }: URL = new URL(input);

  if (!isHttps(protocol) && !isLocal() && !isLocalhost(hostname))
    throw new Error(`Expected an https URL, got "${input}"`);

  return origin;
});

// NOTE: the chart sends an empty one for none
const slackChannel = makeValidator<string>((input: string): string => {
  if (input && !Common.SLACK_CHANNEL.test(input))
    throw new Error(`Expected a Slack channel's name without the #, or its ID, got "${input}"`);

  return input;
});

function isWeekday(name: string): name is Weekday {
  const isKnown: boolean = Weekdays.some((day) => day === name);

  return isKnown;
}

const weekdays = makeValidator<Weekday[]>((input: string): Weekday[] => {
  const names: string[] = input.split(Common.LIST_SEPARATOR).map((name) => name.trim());
  const days: Weekday[] = names.filter(isWeekday);
  const isValid: boolean = days.length === names.length && new Set(days).size === days.length;

  if (!isValid) throw new Error(`Expected days from ${Weekdays.join()}, each once, got "${input}"`);

  return days;
});

const clockTime = makeValidator<string>((input: string): string => {
  if (!Reports.TIME.test(input))
    throw new Error(`Expected a time from 00:00 to 23:59, as HH:MM, got "${input}"`);

  return input;
});

// NOTE: Intl throws on a zone it does not know
const timeZone = makeValidator<string>((input: string): string => {
  new Intl.DateTimeFormat(undefined, { timeZone: input });

  return input;
});

// NOTE: what a ticket's key may start with; the API refuses any other key
const keyPrefix = makeValidator<string>((input: string): string => {
  if (!Tickets.KEY_PREFIX.test(input))
    throw new Error(`Expected 2 to 10 capital letters, got "${input}"`);

  return input;
});

const emails = makeValidator<string[]>((input: string): string[] => {
  const list: string[] = input
    .split(Common.LIST_SEPARATOR)
    .map((email) => email.trim().toLowerCase())
    .filter(isSent);

  const isValid: boolean = !isEmpty(list) && list.every(isEmail);

  if (!isValid) throw new Error(`Expected emails separated by commas, got "${input}"`);

  return list;
});

// NOTE: the message leaves the value out, as it is a key
const secretKey = makeValidator<string>((input: string): string => {
  if (!Secrets.KEY.test(input))
    throw new Error('Expected 64 hex characters, as `openssl rand -hex 32` prints');

  return input;
});

function isLongToken(token: string): boolean {
  const isLong: boolean = token.length >= Secrets.CONTROLLER_TOKEN_MIN_LENGTH;

  return isLong;
}

// NOTE: the message leaves the value out, as it is a secret
const controllerToken = makeValidator<string>((input: string): string => {
  if (!isLongToken(input))
    throw new Error(`Expected at least ${Secrets.CONTROLLER_TOKEN_MIN_LENGTH} characters`);

  return input;
});

// NOTE: without sign-in anyone who reaches forge is an admin, so only a local run may turn it off
const authDisabled = makeValidator<boolean>((input: string): boolean => {
  const isDisabled: boolean = isTrue(input);

  if (!isDisabled && !isFalse(input)) throw new Error(`Expected true or false, got "${input}"`);

  if (isDisabled && !isLocal()) throw new Error('Expected false, as CLUSTER is not local');

  return isDisabled;
});

// NOTE: only "true" counts, so any other value keeps the sign-in settings required
function isAuthDisabled(): boolean {
  const isDisabled: boolean = isTrue(process.env.AUTH_DISABLED);

  return isDisabled;
}

// NOTE: required, unless sign-in is off and nothing reads it
function forSignIn<T>(unused: T): { default?: T } {
  const spec: { default?: T } = isAuthDisabled() ? { default: unused } : {};

  return spec;
}

// NOTE: an organization's login, which also names its Secret in Kubernetes and its folder in GITHUB_APPS_DIR
const login = makeValidator<string>((input: string): string => {
  if (!GitHub.LOGIN.test(input))
    throw new Error(
      `Expected a GitHub login of up to 39 letters, digits and dashes, got "${input}"`,
    );

  return input;
});

// NOTE: only a path counts: unset or empty keeps the one App of GITHUB_APP_ID
function hasAppsDir(): boolean {
  const isSet: boolean = isSent(process.env.GITHUB_APPS_DIR ?? Common.EMPTY_STRING);

  return isSet;
}

// NOTE: required, unless GITHUB_APPS_DIR holds every organization's App and nothing reads it
function forOneApp(): { default?: string } {
  const spec: { default?: string } = hasAppsDir() ? { default: Common.EMPTY_STRING } : {};

  return spec;
}

function isPollQueue(): boolean {
  const isPoll: boolean = process.env.RUN_QUEUE === POLL_QUEUE;

  return isPoll;
}

// NOTE: required, unless the controller asks forge for the runs and nothing reads it
function forKafka(): { default?: string } {
  const spec: { default?: string } = isPollQueue() ? { default: Common.EMPTY_STRING } : {};

  return spec;
}

// NOTE: set but empty means no gateway; left out means the default one. envalid itself reads both as unset
function isGatewayOff(): boolean {
  const isOff: boolean = process.env.LLM_BASE_URL?.trim() === Common.EMPTY_STRING;

  return isOff;
}

function defaultGateway(): string {
  const address: string = isGatewayOff() ? Common.EMPTY_STRING : EnvDefaults.LLM_BASE_URL;

  return address;
}

const sweepMin: number = minSweepInterval();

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
  // NOTE: poll runs forge without Kafka: the controller asks GET /v1/controller/runs for the runs
  RUN_QUEUE: str({ choices: RunQueues, default: EnvDefaults.RUN_QUEUE }),
  // NOTE: the secret the controller sends with poll; not used with kafka
  CONTROLLER_TOKEN: controllerToken({ default: undefined, requiredWhen: isPollQueue }),
  KAFKA_HOST: str(forKafka()),
  // NOTE: 0 is rejected: the broker confirms nothing, so a lost send would look like a success
  KAFKA_ACKS: num({ choices: Kafka.ACKS_CHOICES, default: EnvDefaults.KAFKA_ACKS }),
  KAFKA_STATION_REQUESTED_TOPIC: str({ default: EnvDefaults.KAFKA_STATION_REQUESTED_TOPIC }),
  TICKET_KEY_PREFIX: keyPrefix({ default: EnvDefaults.TICKET_KEY_PREFIX }),
  // NOTE: how often the timeout sweep looks for stuck runs (ms)
  RUN_SWEEP_INTERVAL: bounded('RUN_SWEEP_INTERVAL', Common.MAX_TIMER_DELAY, sweepMin),
  // NOTE: a run still requested this long after it was created is failed (ms)
  RUN_REQUESTED_TIMEOUT: bounded('RUN_REQUESTED_TIMEOUT'),
  // NOTE: at least the Job's 55-minute deadline, or the sweep would fail runs the pod still works on
  RUN_RUNNING_TIMEOUT: bounded('RUN_RUNNING_TIMEOUT'),
  // NOTE: at least a minute, so the sweep never merges again a ticket whose merge is still going
  RUN_MERGE_TIMEOUT: bounded('RUN_MERGE_TIMEOUT'),
  // NOTE: the sweep deletes the events of a run once they are this old (days)
  RUN_EVENTS_TTL_DAYS: bounded('RUN_EVENTS_TTL_DAYS', RUN_EVENTS_TTL_LIMIT),
  // NOTE: how many build runs in a row may fix failed checks before a person decides; 0 turns them off
  CHECKS_MAX_ROUNDS: bounded('CHECKS_MAX_ROUNDS', CHECKS_ROUNDS_LIMIT),
  // NOTE: checks not finished this long after the build ended wait for a person (ms)
  CHECKS_TIMEOUT: bounded('CHECKS_TIMEOUT'),
  // NOTE: checks are first read this long after the build ended, as GitHub takes a moment to start them (ms)
  CHECKS_GRACE: bounded('CHECKS_GRACE'),
  // NOTE: how many build runs in a row may fix merge conflicts before a person decides; 0 turns them off
  CONFLICTS_MAX_ROUNDS: bounded('CONFLICTS_MAX_ROUNDS', CHECKS_ROUNDS_LIMIT),
  // NOTE: how many build runs may fix what forge's reviewer refused before a person decides; 0 turns them off
  REVIEW_MAX_ROUNDS: bounded('REVIEW_MAX_ROUNDS', CHECKS_ROUNDS_LIMIT),
  GITHUB_APP_ID: str(forOneApp()),
  // NOTE: the organization of a ticket that names none; with the one App of GITHUB_APP_ID, the only one
  GITHUB_ORG: login(),
  GITHUB_APP_PRIVATE_KEY: str(forOneApp()),
  GITHUB_API_URL: secureUrl({ default: EnvDefaults.GITHUB_API_URL }),
  // NOTE: optional, so an upgrade without the webhook-secret key starts; unset, the hook answers 401
  GITHUB_WEBHOOK_SECRET: str({ default: undefined }),
  // NOTE: optional: a folder per organization, named by its login, with its own App's files; then the three App settings above are not read
  GITHUB_APPS_DIR: str({ default: undefined }),
  // NOTE: optional: unset, a month's spend has no limit
  BUDGET_MONTHLY_USD: usd({ default: undefined }),
  // NOTE: optional: unset, a ticket's spend has no limit
  BUDGET_TICKET_CAP_USD: usd({ default: undefined }),
  // NOTE: optional: unset, nobody can save an AI plan token and LiteLLM pays for every run; without a gateway only a plan can pay
  AI_CREDENTIALS_KEY: secretKey({ default: undefined, requiredWhen: isGatewayOff }),
  // NOTE: optional: unset or empty, a merged ticket is done with no post
  SLACK_CHANNEL: slackChannel({ default: undefined }),
  // NOTE: optional, but needed with SLACK_CHANNEL
  SLACK_BOT_TOKEN: str({ default: undefined }),
  SLACK_API_URL: secureUrl({ default: EnvDefaults.SLACK_API_URL }),
  // NOTE: the daily report also needs SLACK_CHANNEL; it is due from this time until midnight, by the clock of the time zone
  DAILY_REPORT_ENABLED: bool({ default: EnvDefaults.DAILY_REPORT_ENABLED }),
  DAILY_REPORT_DAYS: weekdays({ default: EnvDefaults.DAILY_REPORT_DAYS }),
  DAILY_REPORT_TIME: clockTime({ default: EnvDefaults.DAILY_REPORT_TIME }),
  DAILY_REPORT_TIME_ZONE: timeZone({ default: EnvDefaults.DAILY_REPORT_TIME_ZONE }),
  // NOTE: the LLM gateway of the agents; plain http is fine, as it runs in the cluster; set but empty, there is none
  LLM_BASE_URL: url({ default: defaultGateway() }),
  // NOTE: optional: unset, GET /v1/models says so and no model can be saved for an agent
  LLM_API_KEY: str({ default: undefined }),
  LLM_TIMEOUT: bounded('LLM_TIMEOUT'),
  // NOTE: the pipeline file, read once at boot; the chart mounts it from a ConfigMap
  PIPELINE_CONFIG_PATH: str(),
  PUBLIC_URL: publicUrl(forSignIn(Common.EMPTY_STRING)),
  OIDC_ISSUER_URL: secureUrl({ default: EnvDefaults.OIDC_ISSUER_URL }),
  OIDC_CLIENT_ID: str(forSignIn(Common.EMPTY_STRING)),
  OIDC_CLIENT_SECRET: str(forSignIn(Common.EMPTY_STRING)),
  // NOTE: active admins once they sign in: the first ones, and, with a new email, the way back in
  ADMIN_EMAILS: emails(forSignIn<string[]>([])),
  // NOTE: every request is then an admin, named by X-User-Id
  AUTH_DISABLED: authDisabled({ default: EnvDefaults.AUTH_DISABLED }),
});

export { env };
