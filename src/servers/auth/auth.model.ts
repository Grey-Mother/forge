import { sessions, users } from '../../integrations/postgres/postgres.definitions';
import { userSchema, Actor } from '../users/users.types';
import { Postgres } from '../../integrations/postgres';
import { randomBytes, createHash } from 'crypto';
import { Auth } from '../../helpers/constants';
import { and, lte, eq, gt } from 'drizzle-orm';

const actorSchema = userSchema.pick({ id: true, email: true, role: true });

export class AuthModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: answers the cookie's token; only its hash is stored. Expired sessions go at the same time
  async createSession(userId: string): Promise<string> {
    const token: string = randomBytes(Auth.TOKEN_BYTES).toString(Auth.TOKEN_ENCODING);
    const created: number = Date.now();

    await this.db.delete(sessions).where(lte(sessions.expires, created));
    await this.db.insert(sessions).values({
      id: this.hash(token),
      user_id: userId,
      expires: created + Auth.SESSION_TTL_MS,
      created,
    });

    return token;
  }

  // NOTE: read on every request, so a role change or a removal counts from the next one
  async getActor(token: string): Promise<Actor | undefined> {
    const [row] = await this.db
      .select({ id: users.id, email: users.email, name: users.name, role: users.role })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.user_id))
      .where(
        and(
          eq(sessions.id, this.hash(token)),
          gt(sessions.expires, Date.now()),
          eq(users.status, 'active'),
        ),
      );

    if (!row) return undefined;

    const { name, ...rest } = row;
    const actor: Actor = { ...actorSchema.parse(rest), ...(name && { name }) };

    return actor;
  }

  async deleteSession(token: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.id, this.hash(token)));
  }

  private hash(token: string): string {
    const hash: string = createHash(Auth.HASH_ALGORITHM).update(token).digest(Auth.HASH_ENCODING);

    return hash;
  }
}
