import { oauthRecords, sessions, users } from '../../integrations/postgres/postgres.definitions';
import { aiCredentials, apiTokens } from '../../integrations/postgres/postgres.definitions';
import { CreateUserInput, UpdateUserInput, CountedUser } from './users.types';
import { userSchema, UserPage, Identity, User } from './users.types';
import { UserRow } from '../../integrations/postgres/postgres.types';
import { isNull, and, asc, SQL, sql, eq, ne, or } from 'drizzle-orm';
import { Pagination } from '../../middlewares/paginate';
import { Postgres } from '../../integrations/postgres';
import { LocalUser } from '../../helpers/constants';
import { randomUUID } from 'crypto';

// NOTE: holds the row until the transaction ends, so nobody is removed between this check and what it allows
export async function lockActive(tx: Postgres, userId: string): Promise<boolean> {
  const where: SQL | undefined = and(eq(users.id, userId), eq(users.status, 'active'));
  const locked: Pick<UserRow, 'id'>[] = await tx
    .select({ id: users.id })
    .from(users)
    .where(where)
    .for('share');

  const isActive: boolean = locked.length > 0;

  return isActive;
}

// NOTE: makes the row an AI plan needs without sign-in, active again when an admin removed it
export async function ensureLocalUser(tx: Postgres): Promise<void> {
  const created: number = Date.now();
  const where: SQL = eq(users.id, LocalUser.ID);

  // NOTE: no target, as two first saves at once can also collide on the email
  await tx
    .insert(users)
    .values({
      id: LocalUser.ID,
      email: LocalUser.EMAIL,
      name: LocalUser.NAME,
      role: LocalUser.ROLE,
      status: 'active',
      created,
      modified: created,
    })
    .onConflictDoNothing();

  await tx.update(users).set({ status: 'active' }).where(where);
}

export class UsersModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: a taken email throws the unique violation; the constraint decides, also in parallel invites
  async invite({ email, role }: CreateUserInput, invited_by: string): Promise<User> {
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
    const where: SQL = eq(users.id, userId);
    const user: User | undefined = await this.findOne(where);

    return user;
  }

  // NOTE: the person an invite lets in with this email, whether they signed in yet or not
  async getInvited(email: string): Promise<User | undefined> {
    const where: SQL | undefined = this.whereInvited(email);
    const user: User | undefined = await this.findOne(where);

    return user;
  }

  async list({ limit, offset }: Pagination): Promise<UserPage> {
    const byEmail: SQL = asc(users.email);
    const rows: CountedUser[] = await this.db
      .select({ user: users, total: sql<number>`count(*) over()`.mapWith(Number) })
      .from(users)
      .orderBy(byEmail)
      .limit(limit)
      .offset(offset);

    const data: User[] = rows.map(({ user }) => this.toUser(user));
    // NOTE: the total is read from the first row; a page with no rows needs its own count
    const total: number = rows.length ? rows[0].total : await this.db.$count(users);

    return { data, total };
  }

  // NOTE: removing and restoring both end the sessions, tokens, connected apps and AI plans; a status the person already has ends nothing
  async update(userId: string, input: UpdateUserInput): Promise<User | undefined> {
    const { role, status }: UpdateUserInput = input;
    const where: SQL = eq(users.id, userId);
    const restored: SQL = this.toRestoredStatus();
    const modified: number = Date.now();

    const row: UserRow | undefined = await this.db.transaction(async (tx) => {
      const [previous]: Pick<UserRow, 'status'>[] = await tx
        .select({ status: users.status })
        .from(users)
        .where(where)
        .for('update');

      const [updated]: UserRow[] = await tx
        .update(users)
        .set({
          ...(role && { role }),
          ...(this.isDisabled(status) && { status, subject: null, nickname: null }),
          ...(this.isActive(status) && { status: restored }),
          modified,
        })
        .where(where)
        .returning();

      if (this.isDisabled(previous?.status) || this.isDisabled(status)) {
        await this.endAccess(tx, userId);
      }

      return updated;
    });

    if (!row) return undefined;

    const user: User = this.toUser(row);

    return user;
  }

  async setNickname(userId: string, nickname: string): Promise<User | undefined> {
    const where: SQL = eq(users.id, userId);
    const modified: number = Date.now();

    const [row]: UserRow[] = await this.db
      .update(users)
      .set({ nickname: nickname || null, modified })
      .where(where)
      .returning();

    if (!row) return undefined;

    const user: User = this.toUser(row);

    return user;
  }

  // NOTE: one statement, so it never brings back a person disabled meanwhile; no row means no access
  async signIn({ subject, email, name }: Identity): Promise<User | undefined> {
    const isInvited: SQL | undefined = this.whereInvited(email);
    const isSameAccount: SQL | undefined = this.whereSameAccount(subject);
    const where: SQL | undefined = and(isInvited, isSameAccount);
    const modified: number = Date.now();

    const [row]: UserRow[] = await this.db
      .update(users)
      .set({ status: 'active', subject, ...(name && { name }), modified })
      .where(where)
      .returning();

    if (!row) return undefined;

    const user: User = this.toUser(row);

    return user;
  }

  // NOTE: for ADMIN_EMAILS: an admin whatever the row said before, unless signIn will refuse the account
  async ensureAdmin({ email, subject }: Identity): Promise<void> {
    const created: number = Date.now();
    const setWhere: SQL | undefined = this.whereSameAccount(subject);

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
        setWhere,
      });
  }

  private async endAccess(tx: Postgres, userId: string): Promise<void> {
    const isTheirs: SQL = eq(sessions.user_id, userId);
    const isTheirToken: SQL = eq(apiTokens.user_id, userId);
    const isTheirPlan: SQL = eq(aiCredentials.user_id, userId);
    const isTheirApp: SQL = eq(oauthRecords.user_id, userId);

    await tx.delete(sessions).where(isTheirs);
    await tx.delete(apiTokens).where(isTheirToken);
    await tx.delete(aiCredentials).where(isTheirPlan);
    await tx.delete(oauthRecords).where(isTheirApp);
  }

  private async findOne(where?: SQL): Promise<User | undefined> {
    const [row]: UserRow[] = await this.db.select().from(users).where(where);

    if (!row) return undefined;

    const user: User = this.toUser(row);

    return user;
  }

  private whereInvited(email: string): SQL | undefined {
    const conditions: SQL[] = [eq(users.email, email), ne(users.status, 'disabled')];
    const where: SQL | undefined = and(...conditions);

    return where;
  }

  // NOTE: the first sign-in ties a person to their account at the provider
  private whereSameAccount(subject: string): SQL | undefined {
    const conditions: SQL[] = [isNull(users.subject), eq(users.subject, subject)];
    const where: SQL | undefined = or(...conditions);

    return where;
  }

  // NOTE: disabling forgot the provider's account, so a restored person is invited until they sign in
  private toRestoredStatus(): SQL {
    const restored: SQL = sql`case when ${users.subject} is null then 'invited' else 'active' end`;

    return restored;
  }

  private isDisabled(status?: string): boolean {
    const disabled: boolean = status === 'disabled';

    return disabled;
  }

  private isActive(status?: string): boolean {
    const active: boolean = status === 'active';

    return active;
  }

  // NOTE: the provider's subject stays in the database
  private toUser({ subject: _subject, ...row }: UserRow): User {
    const { name, nickname, invited_by, created, modified, ...rest }: Omit<UserRow, 'subject'> =
      row;

    const user: User = userSchema.parse({
      ...rest,
      ...(name && { name }),
      ...(nickname && { nickname }),
      ...(invited_by && { invited_by }),
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return user;
  }
}
