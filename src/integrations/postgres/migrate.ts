import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { levelFields } from '../../helpers/log-level';
import { drizzle } from 'drizzle-orm/node-postgres';
import { exit } from '../../helpers/utils';
import { migrateEnv } from './migrate.env';
import pino, { Logger } from 'pino';
import { join } from 'path';
import { Pool } from 'pg';

// NOTE: its own logger, as helpers/logger would load every setting of the API through helpers/env
const logger: Logger = pino({
  level: migrateEnv.LOG_LEVEL,
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: { level: levelFields },
});

/*
  Runs as the Helm chart's pre-install/pre-upgrade Job before each rollout, and locally via
  `pnpm migrate`. Migrations are generated with `pnpm db:generate` and committed; the
  Dockerfile copies the folder next to this file in dist/.
 */
async function run(pool = new Pool({ connectionString: migrateEnv.DATABASE_URL })): Promise<void> {
  try {
    const migrationsFolder: string = join(__dirname, 'migrations');

    await migrate(drizzle(pool), { migrationsFolder });

    logger.info('Database migrations applied');
  } finally {
    await pool?.end();
  }
}

async function main(): Promise<void> {
  try {
    await run();
  } catch (err) {
    logger.fatal({ err }, 'Database migrations failed');

    exit(1);
  }
}

void main();
