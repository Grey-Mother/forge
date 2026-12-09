import { gates, stations, tickets } from '../../src/integrations/postgres/postgres.definitions';
import { GateRow, Postgres, StationRow } from '../../src/integrations/postgres/postgres.types';
import { Station, TicketStatus } from '../../src/servers/tickets/tickets.types';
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

  // Moves a run's `created` and/or `modified` (when it last moved, e.g. started) `ms` back.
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

  async setTicketStation(ticketId: string, station: Station): Promise<void> {
    await this.db.update(tickets).set({ station }).where(eq(tickets.id, ticketId));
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
