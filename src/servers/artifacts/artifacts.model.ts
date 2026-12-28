import {
  CreateArtifactInput,
  UpdateArtifactInput,
  ArtifactSummaryRow,
  ArtifactFilters,
  ArtifactSummary,
  CountedArtifact,
  DeletedArtifact,
  ListedArtifact,
  ArtifactPage,
  Artifact,
} from './artifacts.types';
import {
  ticketArtifacts,
  artifacts,
  tickets,
} from '../../integrations/postgres/postgres.definitions';
import { artifactTicketSchema, ArtifactTicketRow, ArtifactTicket } from '../tickets/tickets.types';
import { artifactSummaryColumns } from '../../integrations/postgres/postgres.definitions';
import { ArtifactRow } from '../../integrations/postgres/postgres.types';
import { inArray, desc, and, asc, SQL, sql, eq } from 'drizzle-orm';
import { toArtifactSummary, toArtifact } from '../../helpers/utils';
import { Pagination, SortOrder } from '../../middlewares/paginate';
import { Postgres } from '../../integrations/postgres';
import { GATE_KINDS } from '../tickets/tickets.types';
import { UNSET_RISK } from '../../helpers/constants';
import { PgColumn } from 'drizzle-orm/pg-core';
import { randomUUID } from 'crypto';

export const artifactTicketColumns = {
  id: tickets.id,
  key: tickets.key,
  title: tickets.title,
  station: tickets.station,
  status: tickets.status,
};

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

  // NOTE: the risk of a ticket that has the artifact and whose risk opens no gate, as TicketsService.isUngated tells; undefined when none has it
  async findUngatedRisk(artifactId: string): Promise<string | undefined> {
    const level: SQL<string> = sql<string>`coalesce(${tickets.risk_level}, ${UNSET_RISK})`;
    const gates: SQL = sql`${tickets.pipeline} -> 'risks' -> ${level} -> 'gates'`;
    const opened: SQL = sql`${sql.param([...GATE_KINDS])}::text[]`;
    const where: SQL | undefined = and(
      eq(ticketArtifacts.artifact_id, artifactId),
      sql`not ${gates} ?| ${opened}`,
    );

    const [row]: { level: string }[] = await this.db
      .select({ level })
      .from(ticketArtifacts)
      .innerJoin(tickets, eq(tickets.id, ticketArtifacts.ticket_id))
      .where(where)
      .limit(1);

    const ungated: string | undefined = row?.level;

    return ungated;
  }

  async getById(artifactId: string): Promise<Artifact | undefined> {
    const where: SQL = eq(artifacts.id, artifactId);
    const artifact: Artifact | undefined = await this.findOne(where);

    return artifact;
  }

  // NOTE: the tickets that have the artifact in the order it was attached to them; ties are ordered by ticket id
  async listTickets(artifactId: string): Promise<ArtifactTicket[]> {
    const attached: Map<string, ArtifactTicket[]> = await this.mapTickets([artifactId]);
    const listed: ArtifactTicket[] = attached.get(artifactId) ?? [];

    return listed;
  }

  // NOTE: the tickets of each artifact by its id, in one query for a whole page
  private async mapTickets(artifactIds: string[]): Promise<Map<string, ArtifactTicket[]>> {
    const byArtifact: Map<string, ArtifactTicket[]> = new Map(artifactIds.map((id) => [id, []]));
    const on: SQL = eq(tickets.id, ticketArtifacts.ticket_id);
    const where: SQL = inArray(ticketArtifacts.artifact_id, artifactIds);

    const rows: { artifact_id: string; ticket: ArtifactTicketRow }[] = await this.db
      .select({ artifact_id: ticketArtifacts.artifact_id, ticket: artifactTicketColumns })
      .from(ticketArtifacts)
      .innerJoin(tickets, on)
      .where(where)
      .orderBy(ticketArtifacts.created, ticketArtifacts.ticket_id);

    rows.forEach(({ artifact_id, ticket }) =>
      byArtifact.get(artifact_id)?.push(artifactTicketSchema.parse(ticket)),
    );

    return byArtifact;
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

    const ids: string[] = rows.map(({ artifact }) => artifact.id);
    const attached: Map<string, ArtifactTicket[]> = await this.mapTickets(ids);
    const data: ListedArtifact[] = rows.map(({ artifact }) => ({
      ...toArtifactSummary(artifact),
      tickets: attached.get(artifact.id) ?? [],
    }));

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
