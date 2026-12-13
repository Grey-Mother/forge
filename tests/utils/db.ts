import { GateRow, Postgres, StationRow } from '../../src/integrations/postgres/postgres.types';
import { gates, pullRequests } from '../../src/integrations/postgres/postgres.definitions';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { stations } from '../../src/integrations/postgres/postgres.definitions';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, eq, sql } from 'drizzle-orm';
import dotenv from 'dotenv';
import { Pool } from 'pg';

dotenv.config({ path: `.env`, quiet: true });

// NOTE: direct access to forge's Postgres, only for what the API cannot do: backdate a run, and read
// a run's reason and output, a ticket's gates or a pull request
class DB {
  private readonly pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  private readonly db: Postgres = drizzle(this.pool);

  // NOTE: moves a run's `created` and/or `modified` (when it last moved, e.g. started) `ms` back
  async backdateRun(
    runId: string,
    ms: number,
    columns: ('created' | 'modified')[] = ['created', 'modified'],
  ): Promise<void> {
    const changes = Object.fromEntries(
      columns.map((column) => [column, sql`${stations[column]} - ${ms}`]),
    );

    await this.db.update(stations).set(changes).where(eq(stations.id, runId));
  }

  async getRun(runId: string): Promise<StationRow> {
    const [row]: StationRow[] = await this.db.select().from(stations).where(eq(stations.id, runId));

    return row;
  }

  async listRuns(ticketId: string): Promise<StationRow[]> {
    const rows: StationRow[] = await this.db
      .select()
      .from(stations)
      .where(eq(stations.ticket_id, ticketId));

    return rows;
  }

  async listGates(ticketId: string): Promise<GateRow[]> {
    const rows: GateRow[] = await this.db.select().from(gates).where(eq(gates.ticket_id, ticketId));

    return rows;
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequestRow | undefined> {
    const [row]: PullRequestRow[] = await this.db
      .select()
      .from(pullRequests)
      .where(and(eq(pullRequests.repo, repo), eq(pullRequests.number, number)));

    return row;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export default new DB();
