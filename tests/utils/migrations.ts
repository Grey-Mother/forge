import { McpServerChange } from '../../src/servers/mcp-servers/mcp-servers.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { QueryResult, QueryResultRow, Client } from 'pg';
import { Common } from '../../src/helpers/constants';
import { drizzle } from 'drizzle-orm/node-postgres';
import { randomBytes, randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

const MIGRATIONS: string = join(__dirname, '../../src/integrations/postgres/migrations');
const BREAKPOINT: string = '--> statement-breakpoint';

// NOTE: what the checks of plan_comments read
export interface PlanCommentRow {
  start: number;
  end: number;
  sent: number | null;
  gateId: string | null;
}

// NOTE: a database of its own, since migrations name the public schema and need an empty one
export class ScratchDatabase {
  private readonly name: string = `forge_migrations_${randomBytes(6).toString('hex')}`;
  private admin?: Client;
  private client?: Client;

  // NOTE: for a pool of its own, as a client runs one query at a time
  url(): string {
    const scratch: URL = new URL(`/${this.name}`, process.env.DATABASE_URL);
    const url: string = scratch.toString();

    return url;
  }

  async create(): Promise<void> {
    const base: string = process.env.DATABASE_URL ?? Common.EMPTY_STRING;

    this.admin = new Client({ connectionString: base });
    await this.admin.connect();
    await this.admin.query(`CREATE DATABASE "${this.name}"`);

    this.client = new Client({ connectionString: this.url() });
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

  // NOTE: every migration in order, up to and with this one
  async migrateThrough(tag: string): Promise<void> {
    const tags: string[] = readdirSync(MIGRATIONS)
      .filter((file) => file.endsWith('.sql'))
      .map((file) => file.replace('.sql', Common.EMPTY_STRING))
      .toSorted();

    const last: number = tags.indexOf(tag);

    for (const earlier of tags.slice(0, last + 1)) {
      await this.migrate(earlier);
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

  // NOTE: the columns a check of mcp_servers reads; the others never matter to one
  async insertMcpServer({
    auth_type,
    auth_header,
    organizations,
    stations,
  }: McpServerChange): Promise<void> {
    const id: string = randomUUID();

    await this.query(
      `INSERT INTO mcp_servers (id, name, url, auth_type, auth_header, secret, enabled,
        all_organizations, organizations, stations, token_saved, created, modified)
      VALUES ($1, $2, 'https://mcp.acme.example', $3, $4, 'sealed', true, false, $5, $6, 0, 0, 0)`,
      [id, id, auth_type, auth_header, organizations, stations],
    );
  }

  // NOTE: with the columns the first migration gave the table, as an older forge wrote the row
  async insertArtifact(id: string): Promise<void> {
    await this.query(
      `INSERT INTO artifacts (id, type, name, content, user_id, created, modified)
      VALUES ($1, 'plan', 'Plan', '# Plan', '*', 0, 0)`,
      [id],
    );
  }

  // NOTE: the columns a check of plan_comments reads; its keys are left out, as no row they name exists here
  async insertPlanComment({ start, end, sent, gateId }: PlanCommentRow): Promise<void> {
    const id: string = randomUUID();

    await this.query('SET session_replication_role = replica');
    await this.query(
      `INSERT INTO plan_comments (id, ticket_id, artifact_id, plan_version, start_line, end_line,
        quote, body, user_id, sent, sent_gate_id, created, modified)
      VALUES ($1, $1, $1, 0, $2, $3, '', 'Why?', '*', $4, $5, 0, 0)`,
      [id, start, end, sent, gateId],
    );
  }

  // NOTE: with the columns the first migration gave the table, as an older pod writes the row
  async insertTicket(id: string): Promise<void> {
    await this.query(
      `INSERT INTO tickets (id, key, title, description, type, status, origin, repositories, tags,
        dod, pipeline_id, user_id, station, auto_approve, pipeline, created, modified)
      VALUES ($1, $2, 'Ticket', 'Text', 'triage', 'ready', 'api', '{}', '{}',
        '{}', $1, '*', 'intake', false, '{}', 0, 0)`,
      [id, id],
    );
  }

  async setParent(id: string, parentId: string, partNumber: number | null): Promise<void> {
    await this.query('UPDATE tickets SET parent_id = $2, part_number = $3 WHERE id = $1', [
      id,
      parentId,
      partNumber,
    ]);
  }

  async readTicket(id: string, columns: string[]): Promise<QueryResultRow[]> {
    const { rows }: QueryResult = await this.query(
      `SELECT ${columns.join(', ')} FROM tickets WHERE id = $1`,
      [id],
    );

    return rows;
  }

  async deleteTicket(id: string): Promise<void> {
    await this.query('DELETE FROM tickets WHERE id = $1', [id]);
  }

  // NOTE: forge's own model on this database
  artifacts(): ArtifactsModel {
    if (!this.client) throw new Error('The scratch database was not created');

    const model: ArtifactsModel = new ArtifactsModel(drizzle(this.client));

    return model;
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
