import { tickets, webhookDeliveries } from '../../src/integrations/postgres/postgres.definitions';
import { GateRow, Postgres, StationRow } from '../../src/integrations/postgres/postgres.types';
import { gates, pullRequests } from '../../src/integrations/postgres/postgres.definitions';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { stations } from '../../src/integrations/postgres/postgres.definitions';
import { GateKind } from '../../src/servers/tickets/tickets.types';
import { drizzle } from 'drizzle-orm/node-postgres';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Pool, PoolClient } from 'pg';
import { randomUUID } from 'crypto';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

// NOTE: direct access to forge's Postgres, only for what the API cannot do: backdate a run or a
// ticket, end a run without moving its ticket, hold a ticket's lock, delete hook deliveries, and
// read a run's reason and output, a
// ticket's gates or a pull request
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

  // NOTE: moves a ticket's `modified`, when it last moved, `ms` back, as if it had waited that long
  async backdateTicket(ticketId: string, ms: number): Promise<void> {
    await this.db
      .update(tickets)
      .set({ modified: sql`${tickets.modified} - ${ms}` })
      .where(eq(tickets.id, ticketId));
  }

  // NOTE: ends a run without the orchestrator, as if forge stopped right after it committed it
  async succeedRun(runId: string): Promise<void> {
    await this.db.update(stations).set({ status: 'succeeded' }).where(eq(stations.id, runId));
  }

  async deleteDeliveries(deliveryIds: string[]): Promise<void> {
    if (deliveryIds.length === 0) return;

    await this.db
      .delete(webhookDeliveries)
      .where(inArray(webhookDeliveries.delivery_id, deliveryIds));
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

  // NOTE: a gate the orchestrator would never open, to check what the database itself refuses
  async insertOpenGate(ticketId: string, kind: GateKind): Promise<void> {
    const now: number = Date.now();

    await this.db.insert(gates).values({
      id: randomUUID(),
      ticket_id: ticketId,
      kind,
      status: 'open',
      created: now,
      modified: now,
    });
  }

  async getPullRequest(repo: string, number: number): Promise<PullRequestRow | undefined> {
    const [row]: PullRequestRow[] = await this.db
      .select()
      .from(pullRequests)
      .where(and(eq(pullRequests.repo, repo), eq(pullRequests.number, number)));

    return row;
  }

  /**
   * Holds the ticket's row lock, as a slow transaction would, until the answered function is called;
   * no API holds a lock on purpose.
   */
  async lockTicket(ticketId: string): Promise<() => Promise<void>> {
    const client: PoolClient = await this.pool.connect();

    await client.query('BEGIN');
    await client.query('SELECT id FROM tickets WHERE id = $1 FOR UPDATE', [ticketId]);

    return async (): Promise<void> => {
      await client.query('COMMIT');
      client.release();
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export default new DB();
