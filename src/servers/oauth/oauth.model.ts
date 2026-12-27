import { oauthRecords, users } from '../../integrations/postgres/postgres.definitions';
import { SQLWrapper, isNull, and, lte, SQL, sql, eq, gt, lt, or } from 'drizzle-orm';
import { TOKEN_ACCESS, TokenAccess, tokenSchema } from '../tokens/tokens.types';
import { OauthRow } from '../../integrations/postgres/postgres.types';
import { Tokens, Oauth, Auth } from '../../helpers/constants';
import { TokenOwner, Token } from '../tokens/tokens.types';
import { Postgres } from '../../integrations/postgres';
import { hashSecret } from '../../helpers/secrets';
import { toLoggable } from '../../helpers/errors';
import { AdapterPayload } from 'oidc-provider';
import { logger } from '../../helpers/logger';
import { alias } from 'drizzle-orm/pg-core';
import { FoundOwner } from './oauth.types';
import { QueryResult } from 'pg';

const { CONNECTION, ACCESS, RENEWAL }: typeof Oauth.KINDS = Oauth.KINDS;
const connections = alias(oauthRecords, 'connections');

// NOTE: the storage of oidc-provider, and the connections forge reads from it
export class OauthModel {
  constructor(private readonly db: Postgres) {}

  async save(kind: string, id: string, payload: AdapterPayload, ttl: number): Promise<void> {
    const { jti: _jti, ...data }: AdapterPayload = payload;
    const created: number = Date.now();
    const expires: number = created + ttl * Auth.MS_PER_SECOND;
    const connectionId: string | undefined = this.isConnection(kind) ? id : data.grantId;

    // NOTE: once in every sign-in and renewal is enough
    if (this.isAccess(kind)) await this.deleteExpired(created);

    await this.db
      .insert(oauthRecords)
      .values({
        kind,
        hash: hashSecret(id),
        connection_id: connectionId,
        user_id: data.accountId,
        data,
        expires,
        created,
      })
      .onConflictDoUpdate({
        target: [oauthRecords.kind, oauthRecords.hash],
        set: { data, expires },
      });
  }

  async find(kind: string, id: string): Promise<AdapterPayload | undefined> {
    const isAlive: SQL = gt(oauthRecords.expires, Date.now());
    const conditions: (SQL | undefined)[] = [this.whereRecord(kind, id), isAlive];
    const where: SQL | undefined = and(...conditions);
    const [row]: OauthRow[] = await this.db.select().from(oauthRecords).where(where);

    if (!row) return undefined;

    const isUsed: boolean = Boolean(row.consumed) && !this.isInGrace(row);
    const payload: AdapterPayload = { ...row.data, jti: id, ...(isUsed && { consumed: true }) };

    return payload;
  }

  // NOTE: the first use counts, or every reuse would start the grace again
  async consume(kind: string, id: string): Promise<void> {
    const consumed: SQL = sql`coalesce(${oauthRecords.consumed}, ${Date.now()})`;
    const where: SQL | undefined = this.whereRecord(kind, id);

    await this.db.update(oauthRecords).set({ consumed }).where(where);
  }

  async delete(kind: string, id: string): Promise<void> {
    const where: SQL | undefined = this.whereRecord(kind, id);

    await this.db.delete(oauthRecords).where(where);
  }

  // NOTE: only one kind, as the library asks for each of them at the same time
  async deleteOfConnection(kind: string, connectionId: string): Promise<void> {
    const conditions: SQL[] = [
      eq(oauthRecords.kind, kind),
      eq(oauthRecords.connection_id, connectionId),
    ];

    const where: SQL | undefined = and(...conditions);

    await this.db.delete(oauthRecords).where(where);
  }

  async setName(connectionId: string, name: string): Promise<void> {
    const where: SQL | undefined = this.whereRecord(CONNECTION, connectionId);

    await this.db.update(oauthRecords).set({ name }).where(where);
  }

  async isConnected(clientId: string): Promise<boolean> {
    const conditions: SQL[] = [
      eq(oauthRecords.kind, CONNECTION),
      gt(oauthRecords.expires, Date.now()),
      sql`${oauthRecords.data} ->> 'clientId' = ${clientId}`,
    ];

    const where: SQL | undefined = and(...conditions);
    const count: number = await this.db.$count(oauthRecords, where);
    const isKnown: boolean = Boolean(count);

    return isKnown;
  }

  async list(userId: string): Promise<Token[]> {
    const conditions: SQL[] = [
      eq(oauthRecords.kind, CONNECTION),
      eq(oauthRecords.user_id, userId),
      gt(oauthRecords.expires, Date.now()),
    ];

    const where: SQL | undefined = and(...conditions);
    const rows: OauthRow[] = await this.db.select().from(oauthRecords).where(where);
    const tokens: Token[] = rows.map((row) => this.toToken(row));

    return tokens;
  }

  // NOTE: with its codes and tokens; false when the person has no such connection, also when it is someone else's
  async disconnect(userId: string, connectionId: string): Promise<boolean> {
    const conditions: SQL[] = [
      eq(oauthRecords.connection_id, connectionId),
      eq(oauthRecords.user_id, userId),
    ];

    const where: SQL | undefined = and(...conditions);
    const { rowCount }: QueryResult = await this.db.delete(oauthRecords).where(where);
    const isDeleted: boolean = Boolean(rowCount);

    return isDeleted;
  }

  // NOTE: needs its connection too, so a token saved next to a revoke or a removal never works
  async getOwner(token: string): Promise<TokenOwner | undefined> {
    const now: number = Date.now();
    const isOwner: SQL = eq(users.id, connections.user_id);
    const isItsConnection: SQL | undefined = this.whereItsConnection(now);
    const conditions: (SQL | undefined)[] = [
      this.whereRecord(ACCESS, token),
      gt(oauthRecords.expires, now),
      eq(users.status, 'active'),
    ];

    const where: SQL | undefined = and(...conditions);

    const [found]: FoundOwner[] = await this.db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        nickname: users.nickname,
        role: users.role,
        token_id: sql<string>`${connections.connection_id}`,
        last_used: connections.last_used,
        data: oauthRecords.data,
      })
      .from(oauthRecords)
      .innerJoin(connections, isItsConnection)
      .innerJoin(users, isOwner)
      .where(where);

    if (!found) return undefined;

    const { data, ...person }: FoundOwner = found;
    const owner: TokenOwner = { ...person, access: this.toAccess(data.scope) };

    return owner;
  }

  // NOTE: the time is checked again here, so of many requests at once only one writes
  async touch(connectionId: string): Promise<void> {
    const now: number = Date.now();
    const stale: SQL | undefined = or(
      isNull(oauthRecords.last_used),
      lt(oauthRecords.last_used, now - Tokens.LAST_USED_MS),
    );

    const conditions: (SQL | undefined)[] = [this.whereRecord(CONNECTION, connectionId), stale];
    const where: SQL | undefined = and(...conditions);

    await this.db.update(oauthRecords).set({ last_used: now }).where(where);
  }

  // NOTE: every level up to the highest one a client named, as each includes those below it
  toAccessList(scope: unknown): TokenAccess[] {
    const scopes: string[] = String(scope).split(' ');
    const highest: number = TOKEN_ACCESS.findLastIndex((access) => scopes.includes(access));
    const list: TokenAccess[] = TOKEN_ACCESS.slice(0, highest + 1);

    return list;
  }

  // NOTE: skips what a removal or revoke is deleting, or the two could deadlock, and only cleans, so it never fails a save
  private async deleteExpired(now: number): Promise<void> {
    const { kind, hash }: typeof oauthRecords = oauthRecords;
    const isExpired: SQL = lte(oauthRecords.expires, now);
    const expired: SQLWrapper = this.db
      .select({ kind, hash })
      .from(oauthRecords)
      .where(isExpired)
      .for('update', { skipLocked: true });

    const where: SQL = sql`(${kind}, ${hash}) in ${expired}`;

    try {
      await this.db.delete(oauthRecords).where(where);
    } catch (err: unknown) {
      logger.warn({ err: toLoggable(err) }, 'Could not delete the expired sign-ins');
    }
  }

  private whereRecord(kind: string, id: string): SQL | undefined {
    const hash: string = hashSecret(id);
    const conditions: SQL[] = [eq(oauthRecords.kind, kind), eq(oauthRecords.hash, hash)];
    const where: SQL | undefined = and(...conditions);

    return where;
  }

  private whereItsConnection(now: number): SQL | undefined {
    const conditions: SQL[] = [
      eq(connections.kind, CONNECTION),
      eq(connections.connection_id, oauthRecords.connection_id),
      gt(connections.expires, now),
    ];

    const where: SQL | undefined = and(...conditions);

    return where;
  }

  private isConnection(kind: string): boolean {
    const isGrant: boolean = kind === CONNECTION;

    return isGrant;
  }

  private isAccess(kind: string): boolean {
    const isAccessToken: boolean = kind === ACCESS;

    return isAccessToken;
  }

  private isRenewal(kind: string): boolean {
    const isRenewalToken: boolean = kind === RENEWAL;

    return isRenewalToken;
  }

  private isInGrace({ kind, consumed }: OauthRow): boolean {
    const isRecent: boolean = Date.now() - (consumed ?? 0) < Oauth.RENEWAL_GRACE_MS;
    const isAgain: boolean = this.isRenewal(kind) && isRecent;

    return isAgain;
  }

  private toAccess(scope?: string): TokenAccess {
    const access: TokenAccess = this.toAccessList(scope).at(-1) ?? 'read';

    return access;
  }

  private toToken({ connection_id, name, data, expires, last_used, created }: OauthRow): Token {
    const [scope]: string[] = Object.values(data.resources ?? {});
    const clientId: string = String(data.clientId);
    const { hostname: host }: URL = new URL(clientId);
    const token: Token = tokenSchema.parse({
      id: connection_id,
      name: name ?? host,
      host,
      access: this.toAccess(scope),
      expires: new Date(expires).toISOString(),
      ...(last_used && { last_used: new Date(last_used).toISOString() }),
      created: new Date(created).toISOString(),
    });

    return token;
  }
}
