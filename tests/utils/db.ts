import { gates, stations, tickets } from '../../src/integrations/postgres/postgres.definitions';
import { GateRow, Postgres, StationRow } from '../../src/integrations/postgres/postgres.types';
import { TicketStatus } from '../../src/servers/tickets/tickets.types';
import { drizzle } from 'drizzle-orm/node-postgres';
import { eq, sql } from 'drizzle-orm';
import dotenv from 'dotenv';
import { Pool } from 'pg';

dotenv.config({ path: `.env`, quiet: true });

// Direct access to forge's Postgres, for what the API cannot do: set up a state, or read a row.
class DB {
  readonly pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  readonly db: Postgres = drizzle(this.pool);

  async setTicketStatus(ticketId: string, status: TicketStatus): Promise<void> {
    await this.db.update(tickets).set({ status }).where(eq(tickets.id, ticketId));
  }

  // Makes a run look `ms` older, as if it was created and last moved that long ago.
  async backdateRun(runId: string, ms: number): Promise<void> {
    await this.db
      .update(stations)
      .set({
        created: sql`${stations.created} - ${ms}`,
        modified: sql`${stations.modified} - ${ms}`,
      })
      .where(eq(stations.id, runId));
  }

  async getRun(runId: string): Promise<StationRow> {
    const [row]: StationRow[] = await this.db.select().from(stations).where(eq(stations.id, runId));

    return row;
  }

  async listGates(ticketId: string): Promise<GateRow[]> {
    const rows: GateRow[] = await this.db.select().from(gates).where(eq(gates.ticket_id, ticketId));

    return rows;
  }

  async countTickets(title: string): Promise<number> {
    const rows = await this.db.select().from(tickets).where(eq(tickets.title, title));

    return rows.length;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

export default new DB();
