import { CreateArtifactInput, CountedArtifact, ArtifactFilters } from './artifacts.types';
import { DeletedArtifact, ArtifactUrlSet, ArtifactPage } from './artifacts.types';
import { artifacts } from '../../integrations/postgres/postgres.definitions';
import { ArtifactRow } from '../../integrations/postgres/postgres.types';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { desc, and, asc, SQL, sql, eq } from 'drizzle-orm';
import { Postgres } from '../../integrations/postgres';
import { toArtifact } from '../../helpers/utils';
import { PgColumn } from 'drizzle-orm/pg-core';
import { Artifact } from './artifacts.types';
import { randomUUID } from 'crypto';

export class ArtifactsModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: a taken url throws the unique violation; the constraint decides, also in parallel creates
  async create(input: CreateArtifactInput, user_id: string): Promise<Artifact> {
    const id: string = randomUUID();
    const created: number = Date.now();

    const [row]: ArtifactRow[] = await this.db
      .insert(artifacts)
      .values({ id, ...input, user_id, created, modified: created })
      .returning();

    const artifact: Artifact = toArtifact(row);

    return artifact;
  }

  // NOTE: one statement, safe in a transaction; DO NOTHING returns no row, a no-op update returns and locks it
  async createOrGet(input: CreateArtifactInput, user_id: string): Promise<Artifact> {
    const id: string = randomUUID();
    const created: number = Date.now();
    const set: ArtifactUrlSet = { url: sql`excluded.url` };

    const [row]: ArtifactRow[] = await this.db
      .insert(artifacts)
      .values({ id, ...input, user_id, created, modified: created })
      .onConflictDoUpdate({ target: artifacts.url, set })
      .returning();

    const artifact: Artifact = toArtifact(row);

    return artifact;
  }

  async getById(artifactId: string): Promise<Artifact | undefined> {
    const where: SQL = eq(artifacts.id, artifactId);
    const artifact: Artifact | undefined = await this.findOne(where);

    return artifact;
  }

  // NOTE: ties are ordered by id, so rows with the same timestamp keep a stable order between pages
  async list(
    filters: ArtifactFilters,
    { limit, offset, sort, sortBy }: Pagination,
  ): Promise<ArtifactPage> {
    const column: PgColumn = this.isModified(sortBy) ? artifacts.modified : artifacts.created;
    const order: typeof asc = this.isAsc(sort) ? asc : desc;
    const where: SQL | undefined = this.toWhere(filters);
    const byColumn: SQL = order(column);
    const byId: SQL = order(artifacts.id);

    const rows: CountedArtifact[] = await this.db
      .select({ artifact: artifacts, total: sql<number>`count(*) over()`.mapWith(Number) })
      .from(artifacts)
      .where(where)
      .orderBy(byColumn, byId)
      .limit(limit)
      .offset(offset);

    const data: Artifact[] = rows.map(({ artifact }) => toArtifact(artifact));
    // NOTE: the total is read from the first row; a page with no rows needs its own count
    const total: number = rows.length ? rows[0].total : await this.db.$count(artifacts, where);

    return { data, total };
  }

  async deleteById(artifactId: string): Promise<DeletedArtifact | undefined> {
    const where: SQL = eq(artifacts.id, artifactId);

    const [deleted]: DeletedArtifact[] = await this.db
      .delete(artifacts)
      .where(where)
      .returning({ id: artifacts.id });

    return deleted;
  }

  private async findOne(where: SQL): Promise<Artifact | undefined> {
    const [row]: ArtifactRow[] = await this.db.select().from(artifacts).where(where);

    if (!row) return undefined;

    const artifact: Artifact = toArtifact(row);

    return artifact;
  }

  private isModified(sortBy: string): boolean {
    const isModified: boolean = sortBy === 'modified';

    return isModified;
  }

  private isAsc(sort: SortOrder): boolean {
    const isAsc: boolean = sort === 'asc';

    return isAsc;
  }

  private toWhere(filters: ArtifactFilters): SQL | undefined {
    const { type, user_id }: ArtifactFilters = filters;
    const conditions: SQL[] = [];

    if (type !== undefined) conditions.push(eq(artifacts.type, type));
    if (user_id !== undefined) conditions.push(eq(artifacts.user_id, user_id));

    const where: SQL | undefined = and(...conditions);

    return where;
  }
}
