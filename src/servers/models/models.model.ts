import { modelSettings } from '../../integrations/postgres/postgres.definitions';
import { ModelSettingsRow } from '../../integrations/postgres/postgres.types';
import { agentSettingsSchema, AgentSettings } from './models.types';
import { Postgres } from '../../integrations/postgres';
import { Database } from '../../helpers/constants';
import { sql, SQL, eq } from 'drizzle-orm';

export class ModelsModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: one save at a time, so two cannot leave a model and an effort that do not fit; reads go on
  async transaction<T>(work: (model: ModelsModel) => Promise<T>): Promise<T> {
    const result: T = await this.db.transaction(async (tx) => {
      const timeout: SQL = sql.raw(`SET LOCAL lock_timeout = ${Database.LOCK_TIMEOUT_MS}`);
      const lock: SQL = sql`LOCK TABLE ${modelSettings} IN SHARE ROW EXCLUSIVE MODE`;
      const model: ModelsModel = new ModelsModel(tx);

      await tx.execute(timeout);
      await tx.execute(lock);

      const output: T = await work(model);

      return output;
    });

    return result;
  }

  async list(): Promise<AgentSettings[]> {
    const rows: ModelSettingsRow[] = await this.db.select().from(modelSettings);
    const settings: AgentSettings[] = rows.map((row) => this.toAgentSettings(row));

    return settings;
  }

  async get(agent: string): Promise<AgentSettings | undefined> {
    const where: SQL = eq(modelSettings.agent, agent);
    const [row]: ModelSettingsRow[] = await this.db.select().from(modelSettings).where(where);

    if (!row) return undefined;

    const settings: AgentSettings = this.toAgentSettings(row);

    return settings;
  }

  async save(row: ModelSettingsRow): Promise<AgentSettings> {
    const { agent: _agent, ...set }: ModelSettingsRow = row;
    const [saved]: ModelSettingsRow[] = await this.db
      .insert(modelSettings)
      .values(row)
      .onConflictDoUpdate({ target: modelSettings.agent, set })
      .returning();

    const settings: AgentSettings = this.toAgentSettings(saved);

    return settings;
  }

  async delete(agent: string): Promise<void> {
    const where: SQL = eq(modelSettings.agent, agent);

    await this.db.delete(modelSettings).where(where);
  }

  private toAgentSettings(row: ModelSettingsRow): AgentSettings {
    const { agent, model, effort, modified, modified_by }: ModelSettingsRow = row;
    const settings: AgentSettings = agentSettingsSchema.parse({
      name: agent,
      ...(model && { model }),
      ...(effort && { effort }),
      modified: new Date(modified).toISOString(),
      modified_by,
    });

    return settings;
  }
}
