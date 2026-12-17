import { sessions, users } from '../../integrations/postgres/postgres.definitions';
import { InviteUserInput, UpdateUserInput, CountedUser } from './users.types';
import { userSchema, UserPage, Identity, User } from './users.types';
import { UserRow } from '../../integrations/postgres/postgres.types';
import { isNull, and, asc, SQL, sql, eq, ne, or } from 'drizzle-orm';
import { Pagination } from '../../middlewares/paginate';
import { Postgres } from '../../integrations/postgres';
import { randomUUID } from 'crypto';

export class UsersModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: a taken email throws the unique violation; the constraint decides, also in parallel invites
  async invite({ email, role }: InviteUserInput, invited_by: string): Promise<User> {
    const created: number = Date.now();

    const [row]: UserRow[] = await this.db
      .insert(users)
      .values({
        id: randomUUID(),
        email: email.toLowerCase(),
        role,
        status: 'invited',
        invited_by,
        created,
        modified: created,
      })
      .returning();

    const user: User = this.toUser(row);

    return user;
  }

  async getById(userId: string): Promise<User | undefined> {
    const [row]: UserRow[] = await this.db.select().from(users).where(eq(users.id, userId));

    if (!row) return undefined;

    const user: User = this.toUser(row);

    return user;
  }

  async list({ limit, offset }: Pagination): Promise<UserPage> {
    const rows: CountedUser[] = await this.db
      .select({ user: users, total: sql<number>`count(*) over()`.mapWith(Number) })
      .from(users)
      .orderBy(asc(users.email))
      .limit(limit)
      .offset(offset);

    const data: User[] = rows.map(({ user }) => this.toUser(user));
    // NOTE: the total is read from the first row; a page with no rows needs its own count
    const total: number = rows.length ? rows[0].total : await this.db.$count(users);

    return { data, total };
  }

  // NOTE: disabling forgets the person's account at the provider, so restoring them is a fresh invite,
  // also for a new account with the same email. Both end their sessions: one saved by a sign-in that
  // ran next to the disabling must not come back with them
  async update(userId: string, input: UpdateUserInput): Promise<User | undefined> {
    const { role, status }: UpdateUserInput = input;

    const row: UserRow | undefined = await this.db.transaction(async (tx) => {
      const [updated]: UserRow[] = await tx
        .update(users)
        .set({
          ...(role && { role }),
          ...(status && { status: this.toStatus(status) }),
          ...(status === 'disabled' && { subject: null }),
          modified: Date.now(),
        })
        .where(eq(users.id, userId))
        .returning();

      if (status) await tx.delete(sessions).where(eq(sessions.user_id, userId));

      return updated;
    });

    if (!row) return undefined;

    const user: User = this.toUser(row);

    return user;
  }

  // NOTE: one statement, so it never brings back a person disabled meanwhile; no row means no access
  async signIn({ subject, email, name }: Identity): Promise<User | undefined> {
    const isSamePerson: SQL | undefined = or(isNull(users.subject), eq(users.subject, subject));

    const [row]: UserRow[] = await this.db
      .update(users)
      .set({ status: 'active', subject, ...(name && { name }), modified: Date.now() })
      .where(and(eq(users.email, email), ne(users.status, 'disabled'), isSamePerson))
      .returning();

    if (!row) return undefined;

    const user: User = this.toUser(row);

    return user;
  }

  // NOTE: for ADMIN_EMAILS: an admin whatever the row said before
  async ensureAdmin(email: string): Promise<void> {
    const created: number = Date.now();

    await this.db
      .insert(users)
      .values({
        id: randomUUID(),
        email,
        role: 'admin',
        status: 'invited',
        created,
        modified: created,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: { role: 'admin', status: 'active' },
      });
  }

  // NOTE: a person restored is invited until they sign in again
  private toStatus(status: 'active' | 'disabled'): SQL | 'disabled' {
    if (status === 'disabled') return status;

    const restored: SQL = sql`case when ${users.subject} is null then 'invited' else 'active' end`;

    return restored;
  }

  // NOTE: the provider's subject stays in the database
  private toUser({ subject: _subject, ...row }: UserRow): User {
    const { name, invited_by, created, modified, ...rest }: Omit<UserRow, 'subject'> = row;

    const user: User = userSchema.parse({
      ...rest,
      ...(name && { name }),
      ...(invited_by && { invited_by }),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return user;
  }
}
