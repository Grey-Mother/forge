import { mcpServers } from '../../integrations/postgres/postgres.definitions';
import { McpServerRow } from '../../integrations/postgres/postgres.types';
import { arrayContains, asc, and, sql, SQL, eq, or } from 'drizzle-orm';
import { Postgres } from '../../integrations/postgres';
import { McpServerChange } from './mcp-servers.types';
import { Database } from '../../helpers/constants';

// NOTE: answers whole rows, the encrypted token included, to the service only
export class McpServersModel {
  constructor(private readonly db: Postgres) {}

  async transaction<T>(work: (model: McpServersModel) => Promise<T>): Promise<T> {
    const result: T = await this.db.transaction(async (tx) => {
      const timeout: SQL = sql.raw(`SET LOCAL lock_timeout = ${Database.LOCK_TIMEOUT_MS}`);
      const model: McpServersModel = new McpServersModel(tx);

      await tx.execute(timeout);

      const output: T = await work(model);

      return output;
    });

    return result;
  }

  async list(): Promise<McpServerRow[]> {
    const byName: SQL = asc(mcpServers.name);
    const rows: McpServerRow[] = await this.db.select().from(mcpServers).orderBy(byName);

    return rows;
  }

  // NOTE: the enabled servers of a ticket's organization, in lower case, and a run's station
  async listForRun(organization: string, station: string): Promise<McpServerRow[]> {
    const conditions: SQL[] = [
      eq(mcpServers.enabled, true),
      arrayContains(mcpServers.stations, [station]),
    ];

    const inOrganization: SQL | undefined = or(
      eq(mcpServers.all_organizations, true),
      arrayContains(mcpServers.organizations, [organization]),
    );

    const where: SQL | undefined = and(...conditions, inOrganization);
    const byName: SQL = asc(mcpServers.name);
    const rows: McpServerRow[] = await this.db
      .select()
      .from(mcpServers)
      .where(where)
      .orderBy(byName);

    return rows;
  }

  // NOTE: holds the row, so two edits at once cannot leave values that do not fit
  async getByIdForUpdate(id: string): Promise<McpServerRow | undefined> {
    const where: SQL = eq(mcpServers.id, id);
    const [row]: McpServerRow[] = await this.db
      .select()
      .from(mcpServers)
      .where(where)
      .for('update');

    return row;
  }

  async create(row: McpServerRow): Promise<McpServerRow> {
    const [created]: McpServerRow[] = await this.db.insert(mcpServers).values(row).returning();

    return created;
  }

  async update(id: string, change: McpServerChange): Promise<McpServerRow> {
    const where: SQL = eq(mcpServers.id, id);
    const [updated]: McpServerRow[] = await this.db
      .update(mcpServers)
      .set(change)
      .where(where)
      .returning();

    return updated;
  }

  // NOTE: undefined when there is none
  async delete(id: string): Promise<McpServerRow | undefined> {
    const where: SQL = eq(mcpServers.id, id);
    const [deleted]: McpServerRow[] = await this.db.delete(mcpServers).where(where).returning();

    return deleted;
  }
}
