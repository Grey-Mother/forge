import { sessions, users } from '../../integrations/postgres/postgres.definitions';
import { actorSchema, ActorRow, Actor } from '../users/users.types';
import { Postgres } from '../../integrations/postgres';
import { and, lte, SQL, eq, gt } from 'drizzle-orm';
import { randomBytes, createHash } from 'crypto';
import { Auth } from '../../helpers/constants';

export class AuthModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: answers the cookie's token; only its hash is stored. Expired sessions go at the same time
  async createSession(userId: string): Promise<string> {
    const token: string = randomBytes(Auth.TOKEN_BYTES).toString(Auth.TOKEN_ENCODING);
    const id: string = this.hash(token);
    const created: number = Date.now();
    const expires: number = created + Auth.SESSION_TTL_MS;
    const isExpired: SQL = lte(sessions.expires, created);

    await this.db.delete(sessions).where(isExpired);
    await this.db.insert(sessions).values({ id, user_id: userId, expires, created });

    return token;
  }

  // NOTE: read on every request, so a role change or a removal counts from the next one
  async getActor(token: string): Promise<Actor | undefined> {
    const id: string = this.hash(token);
    const now: number = Date.now();
    const isOwner: SQL = eq(users.id, sessions.user_id);
    const conditions: SQL[] = [
      eq(sessions.id, id),
      gt(sessions.expires, now),
      eq(users.status, 'active'),
    ];

    const where: SQL | undefined = and(...conditions);

    const [row]: ActorRow[] = await this.db
      .select({
        id: users.id,
        email: users.email,
        name: users.name,
        nickname: users.nickname,
        role: users.role,
      })
      .from(sessions)
      .innerJoin(users, isOwner)
      .where(where);

    if (!row) return undefined;

    const actor: Actor = this.toActor(row);

    return actor;
  }

  async deleteSession(token: string): Promise<void> {
    const id: string = this.hash(token);
    const where: SQL = eq(sessions.id, id);

    await this.db.delete(sessions).where(where);
  }

  private toActor({ name, nickname, ...row }: ActorRow): Actor {
    const actor: Actor = actorSchema.parse({
      ...row,
      ...(name && { name }),
      ...(nickname && { nickname }),
    });

    return actor;
  }

  private hash(token: string): string {
    const hash: string = createHash(Auth.HASH_ALGORITHM).update(token).digest(Auth.HASH_ENCODING);

    return hash;
  }
}
