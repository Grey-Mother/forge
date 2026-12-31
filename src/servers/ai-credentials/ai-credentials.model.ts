import { aiCredentialSchema, SealedToken, AiProvider } from './ai-credentials.types';
import { aiCredentials } from '../../integrations/postgres/postgres.definitions';
import { ensureLocalUser, lockActive } from '../users/users.model';
import { AiCredential, ShownRow } from './ai-credentials.types';
import { inArray, asc, and, SQL, eq } from 'drizzle-orm';
import { Postgres } from '../../integrations/postgres';
import { LocalUser } from '../../helpers/constants';
import { QueryResult } from 'pg';

// NOTE: every column but the token, which only the run that uses it reads
const shownColumns: Omit<(typeof aiCredentials)['_']['columns'], 'secret'> = {
  user_id: aiCredentials.user_id,
  provider: aiCredentials.provider,
  problem: aiCredentials.problem,
  last_failed: aiCredentials.last_failed,
  created: aiCredentials.created,
};

export class AiCredentialsModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: one insert, so a new token never shows the problem of the one it replaces; undefined once the person is removed
  async save({ user_id, provider, secret }: SealedToken): Promise<AiCredential | undefined> {
    const created: number = Date.now();

    const row: ShownRow | undefined = await this.db.transaction(async (tx) => {
      if (this.isLocalUser(user_id)) await ensureLocalUser(tx);

      const isActive: boolean = await lockActive(tx, user_id);

      if (!isActive) return undefined;

      const [inserted]: ShownRow[] = await tx
        .insert(aiCredentials)
        .values({ user_id, provider, secret, created })
        .onConflictDoUpdate({
          target: [aiCredentials.user_id, aiCredentials.provider],
          set: { secret, created, problem: null, last_failed: null },
        })
        .returning(shownColumns);

      return inserted;
    });

    if (!row) return undefined;

    const saved: AiCredential = this.toAiCredential(row);

    return saved;
  }

  async listOf(userIds: string[]): Promise<AiCredential[]> {
    const where: SQL = inArray(aiCredentials.user_id, userIds);
    const byProvider: SQL = asc(aiCredentials.provider);
    const rows: ShownRow[] = await this.db
      .select(shownColumns)
      .from(aiCredentials)
      .where(where)
      .orderBy(byProvider);

    const credentials: AiCredential[] = rows.map((row) => this.toAiCredential(row));

    return credentials;
  }

  // NOTE: false when the person has no token for this provider
  async delete(userId: string, provider: AiProvider): Promise<boolean> {
    const conditions: SQL[] = [
      eq(aiCredentials.user_id, userId),
      eq(aiCredentials.provider, provider),
    ];

    const where: SQL | undefined = and(...conditions);
    const { rowCount }: QueryResult = await this.db.delete(aiCredentials).where(where);
    const isDeleted: boolean = Boolean(rowCount);

    return isDeleted;
  }

  private isLocalUser(userId: string): boolean {
    const isLocal: boolean = userId === LocalUser.ID;

    return isLocal;
  }

  private toAiCredential({ problem, last_failed, created, ...row }: ShownRow): AiCredential {
    const credential: AiCredential = aiCredentialSchema.parse({
      ...row,
      ...(problem && { problem }),
      ...(last_failed && { last_failed: new Date(last_failed).toISOString() }),
      created: new Date(created).toISOString(),
    });

    return credential;
  }
}
