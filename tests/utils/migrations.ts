import { QueryResult, QueryResultRow, Client } from 'pg';
import { Common } from '../../src/helpers/constants';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

const MIGRATIONS: string = join(__dirname, '../../src/integrations/postgres/migrations');
const BREAKPOINT: string = '--> statement-breakpoint';

// NOTE: a database of its own, since migrations name the public schema and need an empty one
export class ScratchDatabase {
  private readonly name: string = `forge_migrations_${randomBytes(6).toString('hex')}`;
  private admin?: Client;
  private client?: Client;

  async create(): Promise<void> {
    const base: string = process.env.DATABASE_URL ?? Common.EMPTY_STRING;
    const scratch: URL = new URL(`/${this.name}`, base);

    this.admin = new Client({ connectionString: base });
    await this.admin.connect();
    await this.admin.query(`CREATE DATABASE "${this.name}"`);

    this.client = new Client({ connectionString: scratch.toString() });
    await this.client.connect();
  }

  // NOTE: runs one migration file in a transaction, statement by statement, as drizzle's migrator does
  async migrate(tag: string): Promise<void> {
    const path: string = join(MIGRATIONS, `${tag}.sql`);
    const text: string = readFileSync(path, 'utf8');
    const statements: string[] = text.split(BREAKPOINT).map((statement) => statement.trim());

    await this.query('BEGIN');

    try {
      for (const statement of statements) {
        await this.query(statement);
      }

      await this.query('COMMIT');
    } catch (error) {
      await this.query('ROLLBACK');

      throw error;
    }
  }

  async insertUser(email: string): Promise<void> {
    const id: string = randomUUID();

    await this.query(
      `INSERT INTO users (id, email, role, status, created, modified)
      VALUES ($1, $2, 'viewer', 'invited', 0, 0)`,
      [id, email],
    );
  }

  async drop(): Promise<void> {
    await this.client?.end();
    await this.admin?.query(`DROP DATABASE IF EXISTS "${this.name}" WITH (FORCE)`);
    await this.admin?.end();
  }

  private async query<T extends QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<QueryResult<T>> {
    if (!this.client) throw new Error('The scratch database was not created');

    const result: QueryResult<T> = await this.client.query<T>(text, values);

    return result;
  }
}
