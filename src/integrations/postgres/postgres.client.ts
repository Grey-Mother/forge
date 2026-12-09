import { drizzle } from 'drizzle-orm/node-postgres';
import { logger } from '../../helpers/logger';
import { Postgres } from './postgres.types';
import { env } from '../../helpers/env';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';

class _PostgresClient {
  readonly shutdownPriority: number = 2;
  // Bound every wait outside a transaction too: getting a connection and running a statement.
  private readonly CONNECTION_TIMEOUT_MS: number = 5_000;
  private readonly STATEMENT_TIMEOUT_MS: number = 15_000;

  private pool?: Pool;
  private db?: Postgres;

  async init(): Promise<Postgres> {
    try {
      this.pool = new Pool({
        connectionString: env.DATABASE_URL,
        application_name: env.APP_NAME,
        connectionTimeoutMillis: this.CONNECTION_TIMEOUT_MS,
        statement_timeout: this.STATEMENT_TIMEOUT_MS,
      });
      this.db = drizzle(this.pool);

      await this.ping();

      logger.info('Postgres client was initialized successfully');

      return this.db;
    } catch (err) {
      logger.error({ err }, 'Postgres client initialization error');

      throw err;
    }
  }

  getDb(): Postgres {
    if (!this.db) throw new Error('Postgres client is not initialized');

    return this.db;
  }

  async ping(): Promise<void> {
    await this.getDb().execute(sql`select 1`);
  }

  async health(): Promise<boolean> {
    try {
      await this.ping();

      return true;
    } catch (err) {
      logger.error({ err }, 'Postgres health check failed');

      return false;
    }
  }

  async close(): Promise<void> {
    await this.pool?.end();

    logger.info('Closing Postgres client connection');
  }
}

const Pg: _PostgresClient = new _PostgresClient();

export { Pg };
