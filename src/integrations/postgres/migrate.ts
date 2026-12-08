import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import { logger } from '../../helpers/logger';
import { exit } from '../../helpers/utils';
import { env } from '../../helpers/env';
import { join } from 'node:path';
import { Pool } from 'pg';

/*
  Runs as the ArgoCD PreSync hook (DB_MIGRATE_CMD) before each rollout, and locally via
  `pnpm migrate`. Migrations are generated with `pnpm db:generate` and committed; the
  Dockerfile copies the folder next to this file in dist/.
 */
async function run(pool = new Pool({ connectionString: env.DATABASE_URL })): Promise<void> {
  try {
    const migrationsFolder: string = join(__dirname, 'migrations');

    await migrate(drizzle(pool), { migrationsFolder });

    logger.info('Database migrations applied');
  } finally {
    await pool?.end();
  }
}

run().catch((err: unknown): void => {
  logger.fatal({ err }, 'Database migrations failed');

  exit(1);
});
