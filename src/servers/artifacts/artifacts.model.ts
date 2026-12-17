import { artifactSummaryColumns } from '../../integrations/postgres/postgres.definitions';
import { CreateArtifactInput, CountedArtifact, ArtifactFilters } from './artifacts.types';
import { UpdateArtifactInput, ArtifactSummaryRow, ArtifactPage } from './artifacts.types';
import { artifacts } from '../../integrations/postgres/postgres.definitions';
import { ArtifactRow } from '../../integrations/postgres/postgres.types';
import { DeletedArtifact, ArtifactSummary } from './artifacts.types';
import { inArray, desc, and, asc, SQL, sql, eq } from 'drizzle-orm';
import { toArtifactSummary, toArtifact } from '../../helpers/utils';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { Postgres } from '../../integrations/postgres';
import { PgColumn } from 'drizzle-orm/pg-core';
import { Artifact } from './artifacts.types';
import { randomUUID } from 'crypto';

export class ArtifactsModel {
  constructor(private readonly db: Postgres) {}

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

  // NOTE: undefined when no artifact has the id
  async update(artifactId: string, input: UpdateArtifactInput): Promise<Artifact | undefined> {
    const where: SQL = eq(artifacts.id, artifactId);
    const modified: number = Date.now();

    const [row]: ArtifactRow[] = await this.db
      .update(artifacts)
      .set({ ...input, modified })
      .where(where)
      .returning();

    if (!row) return undefined;

    const artifact: Artifact = toArtifact(row);

    return artifact;
  }

  async getById(artifactId: string): Promise<Artifact | undefined> {
    const where: SQL = eq(artifacts.id, artifactId);
    const artifact: Artifact | undefined = await this.findOne(where);

    return artifact;
  }

  // NOTE: the artifacts of these ids that exist, without their content
  async listSummariesByIds(artifactIds: string[]): Promise<ArtifactSummary[]> {
    const where: SQL = inArray(artifacts.id, artifactIds);

    const rows: ArtifactSummaryRow[] = await this.db
      .select(artifactSummaryColumns)
      .from(artifacts)
      .where(where);

    const summaries: ArtifactSummary[] = rows.map((row) => toArtifactSummary(row));

    return summaries;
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
      .select({
        artifact: artifactSummaryColumns,
        total: sql<number>`count(*) over()`.mapWith(Number),
      })
      .from(artifacts)
      .where(where)
      .orderBy(byColumn, byId)
      .limit(limit)
      .offset(offset);

    const data: ArtifactSummary[] = rows.map(({ artifact }) => toArtifactSummary(artifact));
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
