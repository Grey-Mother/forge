import { QueryResult, QueryResultRow, Client } from 'pg';
import { Common } from '../../src/helpers/constants';
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

const MIGRATIONS: string = join(__dirname, '../../src/integrations/postgres/migrations');
const BREAKPOINT: string = '--> statement-breakpoint';
const JOURNAL: string = join(MIGRATIONS, 'meta', '_journal.json');
const TAG_SEPARATOR: string = '_';

interface Journal {
  entries: { tag: string }[];
}

// NOTE: every migration's tag, in the order drizzle's migrator runs them
function listTags(): string[] {
  const text: string = readFileSync(JOURNAL, 'utf8');
  const journal: Journal = JSON.parse(text);
  const tags: string[] = journal.entries.map(({ tag }) => tag);

  return tags;
}

// NOTE: the tag of the migration with this name, whatever its number, e.g. runs for 0003_runs
export function findTag(name: string): string {
  const tags: string[] = listTags();
  const tag: string | undefined = tags.find((listed) => isNamed(listed, name));

  if (!tag) throw new Error(`No migration is named ${name}`);

  return tag;
}

function isNamed(tag: string, name: string): boolean {
  const named: boolean = tag.endsWith(`${TAG_SEPARATOR}${name}`);

  return named;
}

export interface SeededStation {
  id: string;
  ticket_id: string;
  status: string;
  attempt: number;
  output: Record<string, unknown> | null;
  created: number;
  modified: number;
}

export interface SeededArtifact {
  id: string;
  type: string;
  name: string;
  url: string;
  created: number;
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

  // NOTE: runs every migration before this one, in order
  async migrateBefore(tag: string): Promise<void> {
    const tags: string[] = listTags();
    const index: number = tags.indexOf(tag);
    const earlier: string[] = tags.slice(0, index);

    for (const listed of earlier) {
      await this.migrate(listed);
    }
  }

  // NOTE: runs the migrations from `first` up to, not including, `last`, in order
  async migrateBetween(first: string, last: string): Promise<void> {
    const tags: string[] = listTags();

    for (const listed of tags.slice(tags.indexOf(first), tags.indexOf(last))) {
      await this.migrate(listed);
    }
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

  // NOTE: a ticket as the migrations before runs store it; its pipeline copy is never read here
  async insertTicket(id: string, key: string, now: number): Promise<void> {
    const pipelineId: string = randomUUID();

    await this.query(
      `INSERT INTO tickets (id, key, title, description, type, status, origin, repositories, tags,
        dod, pipeline_id, user_id, station, auto_approve, pipeline, created, modified)
      VALUES ($1, $2, 'Title', '', 'chore', 'in_progress', 'api', '{}', '{}', '{}', $3, 'user',
        'plan', false, '{}', $4, $4)`,
      [id, key, pipelineId, now],
    );
  }

  async insertUser(email: string): Promise<void> {
    const id: string = randomUUID();

    await this.query(
      `INSERT INTO users (id, email, role, status, created, modified)
      VALUES ($1, $2, 'viewer', 'invited', 0, 0)`,
      [id, email],
    );
  }

  // NOTE: a run as the migrations before runs store it, in the stations table
  async insertStation(station: SeededStation): Promise<void> {
    const { id, ticket_id, status, attempt, output, created, modified }: SeededStation = station;

    await this.query(
      `INSERT INTO stations (id, ticket_id, name, status, attempt, output, created, modified)
      VALUES ($1, $2, 'plan', $3, $4, $5, $6, $7)`,
      [id, ticket_id, status, attempt, output, created, modified],
    );
  }

  // NOTE: what 0003's rollout could leave: a run without its runs row, or one its station moved past
  async deleteRun(id: string): Promise<void> {
    await this.query('DELETE FROM runs WHERE id = $1', [id]);
  }

  async endStation(id: string, output: Record<string, unknown>, modified: number): Promise<void> {
    await this.query(
      `UPDATE stations SET status = 'succeeded', output = $2, modified = $3 WHERE id = $1`,
      [id, output, modified],
    );
  }

  async deleteTicket(id: string): Promise<void> {
    await this.query('DELETE FROM tickets WHERE id = $1', [id]);
  }

  async insertPullRequest(ticketId: string, runId: string): Promise<void> {
    await this.query(
      `INSERT INTO pull_requests (id, ticket_id, run_id, repo, number, url, created, modified)
      VALUES ($1, $2, $3, 'grey-mother/forge', 1, 'https://github.com', 0, 0)`,
      [randomUUID(), ticketId, runId],
    );
  }

  async listPullRequestRuns(): Promise<string[]> {
    const { rows }: QueryResult<{ run_id: string }> = await this.query(
      'SELECT run_id FROM pull_requests',
    );

    const ids: string[] = rows.map(({ run_id }) => run_id);

    return ids;
  }

  // NOTE: an artifact as the migrations before artifacts_content store it: a link, by its url
  async insertArtifact(artifact: SeededArtifact): Promise<void> {
    const { id, type, name, url, created }: SeededArtifact = artifact;

    await this.query(
      `INSERT INTO artifacts (id, type, name, url, user_id, created, modified)
      VALUES ($1, $2, $3, $4, '*', $5, $5)`,
      [id, type, name, url, created],
    );
  }

  // NOTE: every column, so a test sees which the table has; pg answers bigint columns as strings
  async listArtifacts(): Promise<Record<string, unknown>[]> {
    const { rows }: QueryResult<Record<string, unknown>> = await this.query(
      'SELECT * FROM artifacts ORDER BY created',
    );

    return rows;
  }

  async countStations(): Promise<number> {
    const { rows }: QueryResult<{ count: string }> = await this.query(
      'SELECT count(*) AS count FROM stations',
    );

    const count: number = Number(rows[0].count);

    return count;
  }

  // NOTE: r for a table; null when there is no such relation
  async getKind(name: string): Promise<string | null> {
    const { rows }: QueryResult<{ relkind: string }> = await this.query(
      'SELECT relkind FROM pg_class WHERE oid = to_regclass($1)',
      [name],
    );

    const kind: string | null = rows[0]?.relkind ?? null;

    return kind;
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
