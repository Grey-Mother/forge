import { ArtifactFilters, ArtifactPage, CreateArtifactInput } from './artifacts.types';
import { Artifact, artifactSchema, DeletedArtifact } from './artifacts.types';
import { artifacts } from '../../integrations/postgres/postgres.definitions';
import { ArtifactRow } from '../../integrations/postgres/postgres.types';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { and, asc, desc, eq, SQL, sql } from 'drizzle-orm';
import { Postgres } from '../../integrations/postgres';
import { PgColumn } from 'drizzle-orm/pg-core';
import { randomUUID } from 'crypto';

export class ArtifactsModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: undefined when the url is taken; the unique constraint decides, also in parallel creates
  async create(input: CreateArtifactInput, user_id: string): Promise<Artifact | undefined> {
    const id: string = randomUUID();
    const created: number = Date.now();

    const [row]: ArtifactRow[] = await this.db
      .insert(artifacts)
      .values({ id, ...input, user_id, created, modified: created })
      .onConflictDoNothing({ target: artifacts.url })
      .returning();

    if (!row) return undefined;

    const artifact: Artifact = this.toArtifact(row);

    return artifact;
  }

  async getById(artifactId: string): Promise<Artifact | undefined> {
    const where: SQL = eq(artifacts.id, artifactId);
    const artifact: Artifact | undefined = await this.findOne(where);

    return artifact;
  }

  async getByUrl(url: string): Promise<Artifact | undefined> {
    const where: SQL = eq(artifacts.url, url);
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

    const rows: { artifact: ArtifactRow; total: number }[] = await this.db
      .select({ artifact: artifacts, total: sql<number>`count(*) over()`.mapWith(Number) })
      .from(artifacts)
      .where(where)
      .orderBy(byColumn, byId)
      .limit(limit)
      .offset(offset);

    const data: Artifact[] = rows.map(({ artifact }) => this.toArtifact(artifact));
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

    const artifact: Artifact = this.toArtifact(row);

    return artifact;
  }

  private isModified(sortBy: string): boolean {
    return sortBy === 'modified';
  }

  private isAsc(sort: SortOrder): boolean {
    return sort === 'asc';
  }

  private toWhere(filters: ArtifactFilters): SQL | undefined {
    const { type, user_id }: ArtifactFilters = filters;
    const conditions: SQL[] = [];

    if (type !== undefined) conditions.push(eq(artifacts.type, type));
    if (user_id !== undefined) conditions.push(eq(artifacts.user_id, user_id));

    const where: SQL | undefined = and(...conditions);

    return where;
  }

  private toArtifact(row: ArtifactRow): Artifact {
    const { created, modified, ...rest }: ArtifactRow = row;

    const artifact: Artifact = artifactSchema.parse({
      ...rest,
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    });

    return artifact;
  }
}
