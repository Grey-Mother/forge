import { EnvDefaults, LogLevels } from '../../helpers/constants';
import { cleanEnv, str } from 'envalid';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

// NOTE: only what the migration reads, so its Job needs neither Kafka nor the GitHub App
const migrateEnv = cleanEnv(process.env, {
  DATABASE_URL: str(),
  LOG_LEVEL: str({ choices: LogLevels, default: EnvDefaults.LOG_LEVEL }),
});

export { migrateEnv };
