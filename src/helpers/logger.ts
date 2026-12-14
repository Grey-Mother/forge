import { levelFields } from './log-level';
import pino, { Logger } from 'pino';
import { Logs } from './constants';
import { env } from './env';

const logger: Logger = pino({
  level: env.LOG_LEVEL,
  timestamp: pino.stdTimeFunctions.isoTime,
  name: env.APP_NAME,
  formatters: { level: levelFields },
  redact: { paths: Logs.REDACT_PATHS, censor: Logs.CENSOR },
});

export { logger };
