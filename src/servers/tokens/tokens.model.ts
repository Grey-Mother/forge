import { CreateTokenInput, CreatedToken, tokenSchema, TokenOwner, Token } from './tokens.types';
import { apiTokens, users } from '../../integrations/postgres/postgres.definitions';
import { TokenRow } from '../../integrations/postgres/postgres.types';
import { isNull, desc, and, SQL, eq, gt, lt, or } from 'drizzle-orm';
import { createSecret, hashSecret } from '../../helpers/secrets';
import { Postgres } from '../../integrations/postgres';
import { lockActive } from '../users/users.model';
import { Tokens } from '../../helpers/constants';
import { randomUUID } from 'crypto';
import { QueryResult } from 'pg';

export class TokensModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: undefined once the person is removed
  async create(userId: string, input: CreateTokenInput): Promise<CreatedToken | undefined> {
    const { name, access, expires_in_days }: CreateTokenInput = input;
    const token: string = `${Tokens.PREFIX}${createSecret()}`;
    const created: number = Date.now();

    await this.deleteLongExpired(userId, created);

    const row: TokenRow | undefined = await this.db.transaction(async (tx) => {
      const isActive: boolean = await lockActive(tx, userId);

      if (!isActive) return undefined;

      const [inserted]: TokenRow[] = await tx
        .insert(apiTokens)
        .values({
          id: randomUUID(),
          hash: hashSecret(token),
          user_id: userId,
          name,
          access,
          expires: created + expires_in_days * Tokens.DAY_MS,
          created,
        })
        .returning();

      return inserted;
    });

    if (!row) return undefined;

    const saved: CreatedToken = { ...this.toToken(row), token };

    return saved;
  }

  // NOTE: expired ones too, so a client that stopped working is easy to explain
  async list(userId: string): Promise<Token[]> {
    const where: SQL = eq(apiTokens.user_id, userId);
    const newestFirst: SQL = desc(apiTokens.created);
    const rows: TokenRow[] = await this.db
      .select()
      .from(apiTokens)
      .where(where)
      .orderBy(newestFirst);

    const tokens: Token[] = rows.map((row) => this.toToken(row));

    return tokens;
  }

  // NOTE: false when the person has no such token, also when it is someone else's
  async delete(userId: string, tokenId: string): Promise<boolean> {
    const conditions: SQL[] = [eq(apiTokens.id, tokenId), eq(apiTokens.user_id, userId)];
    const where: SQL | undefined = and(...conditions);
    const { rowCount }: QueryResult = await this.db.delete(apiTokens).where(where);
    const isDeleted: boolean = Boolean(rowCount);

    return isDeleted;
  }

  // NOTE: read on every request, so a revoke, a role change or a removal counts from the next one
  async getOwner(token: string): Promise<TokenOwner | undefined> {
    const isOwner: SQL = eq(users.id, apiTokens.user_id);
    const conditions: SQL[] = [
      eq(apiTokens.hash, hashSecret(token)),
      gt(apiTokens.expires, Date.now()),
      eq(users.status, 'active'),
    ];

    const where: SQL | undefined = and(...conditions);

    const [owner]: TokenOwner[] = await this.db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        nickname: users.nickname,
        role: users.role,
        access: apiTokens.access,
        token_id: apiTokens.id,
        last_used: apiTokens.last_used,
      })
      .from(apiTokens)
      .innerJoin(users, isOwner)
      .where(where);

    return owner;
  }

  // NOTE: the time is checked again here, so of many requests at once only one writes
  async touch(tokenId: string): Promise<void> {
    const now: number = Date.now();
    const stale: SQL | undefined = or(
      isNull(apiTokens.last_used),
      lt(apiTokens.last_used, now - Tokens.LAST_USED_MS),
    );

    const where: SQL | undefined = and(eq(apiTokens.id, tokenId), stale);

    await this.db.update(apiTokens).set({ last_used: now }).where(where);
  }

  private async deleteLongExpired(userId: string, now: number): Promise<void> {
    const isOld: SQL = lt(apiTokens.expires, now - Tokens.KEEP_EXPIRED_MS);
    const where: SQL | undefined = and(eq(apiTokens.user_id, userId), isOld);

    await this.db.delete(apiTokens).where(where);
  }

  // NOTE: the hash and the owner stay in the database
  private toToken({ id, name, access, expires, last_used, created }: TokenRow): Token {
    const token: Token = tokenSchema.parse({
      id,
      name,
      access,
      expires: new Date(expires).toISOString(),
      ...(last_used && { last_used: new Date(last_used).toISOString() }),
      created: new Date(created).toISOString(),
    });

    return token;
  }
}
