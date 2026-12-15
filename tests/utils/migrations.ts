import { QueryResult, QueryResultRow, Client } from 'pg';
import { Common } from '../../src/helpers/constants';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

const MIGRATIONS: string = join(__dirname, '../../src/integrations/postgres/migrations');
const BREAKPOINT: string = '--> statement-breakpoint';

export interface SeededStation {
  id: string;
  ticket_id: string;
  status: string;
  attempt: number;
  output: Record<string, unknown> | null;
  created: number;
  modified: number;
}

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

  // NOTE: runs one migration file, statement by statement, as drizzle's migrator splits it
  async migrate(tag: string): Promise<void> {
    const path: string = join(MIGRATIONS, `${tag}.sql`);
    const text: string = readFileSync(path, 'utf8');
    const statements: string[] = text.split(BREAKPOINT).map((statement) => statement.trim());

    for (const statement of statements) {
      await this.query(statement);
    }
  }

  // NOTE: a ticket as 0000 stores it
  async insertTicket(id: string, key: string, now: number): Promise<void> {
    const pipelineId: string = randomUUID();

    await this.query(
      `INSERT INTO tickets (id, key, title, description, type, status, origin, repositories, tags,
        dod, pipeline_id, user_id, station, auto_approve, created, modified)
      VALUES ($1, $2, 'Title', '', 'chore', 'in_progress', 'api', '{}', '{}', '{}', $3, 'user',
        'plan', false, $4, $4)`,
      [id, key, pipelineId, now],
    );
  }

  // NOTE: a run as 0000 stores it, in the stations table
  async insertStation(station: SeededStation): Promise<void> {
    const { id, ticket_id, status, attempt, output, created, modified }: SeededStation = station;

    await this.query(
      `INSERT INTO stations (id, ticket_id, name, status, attempt, output, created, modified)
      VALUES ($1, $2, 'plan', $3, $4, $5, $6, $7)`,
      [id, ticket_id, status, attempt, output, created, modified],
    );
  }

  async hasTable(name: string): Promise<boolean> {
    const { rows }: QueryResult<{ found: string | null }> = await this.query(
      'SELECT to_regclass($1) AS found',
      [name],
    );

    const found: boolean = this.isFound(rows[0].found);

    return found;
  }

  private isFound(regclass: string | null): boolean {
    const found: boolean = regclass !== null;

    return found;
  }

  // NOTE: pg answers bigint and numeric columns as strings
  async listRuns(): Promise<Record<string, unknown>[]> {
    const { rows }: QueryResult<Record<string, unknown>> = await this.query(
      'SELECT * FROM runs ORDER BY attempt',
    );

    return rows;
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
