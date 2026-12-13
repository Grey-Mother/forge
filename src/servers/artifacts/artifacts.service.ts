import { isForeignKeyViolation } from '../../integrations/postgres/postgres.errors';
import { ArtifactFilters, ArtifactList, CreatedArtifact } from './artifacts.types';
import { Artifact, ArtifactPage, CreateArtifactInput } from './artifacts.types';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { Pagination } from '../../middlewares/paginate';
import { DeletedArtifact } from './artifacts.types';
import { ArtifactsModel } from './artifacts.model';
import { Headers } from '../../helpers/constants';
import { Context } from 'koa';

export class ArtifactsService {
  constructor(private readonly artifactsModel: ArtifactsModel) {}

  async createArtifact(ctx: Context, input: CreateArtifactInput): Promise<CreatedArtifact> {
    const userId: string = ctx.get(Headers.X_USER_ID);
    const created: CreatedArtifact = await this.createOrGet(this.artifactsModel, input, userId);

    return created;
  }

  // NOTE: insert first, so the unique constraint settles parallel creates of one url; `model` may be a transaction's
  async createOrGet(
    model: ArtifactsModel,
    input: CreateArtifactInput,
    userId: string,
  ): Promise<CreatedArtifact> {
    const artifact: Artifact | undefined = await model.create(input, userId);

    if (artifact) return { artifact, created: true };

    const existing: Artifact = await this.getExistingByUrl(model, input.url);

    return { artifact: existing, created: false };
  }

  // NOTE: missing only if the artifact was deleted after the insert; a retry creates it
  private async getExistingByUrl(model: ArtifactsModel, url: string): Promise<Artifact> {
    const existing: Artifact | undefined = await model.getByUrl(url);

    if (!existing) throw new Error(`Artifact with url '${url}' was deleted during create`);

    return existing;
  }

  async listArtifacts(ctx: Context, filters: ArtifactFilters): Promise<ArtifactList> {
    const pagination: Pagination = ctx.state.pagination;
    const { page, limit }: Pagination = pagination;
    const { data, total }: ArtifactPage = await this.artifactsModel.list(filters, pagination);
    const list: ArtifactList = { metadata: { limit, page, total }, data };

    return list;
  }

  async deleteArtifactById(ctx: Context): Promise<void> {
    const artifactId: string = ctx.params.id;
    const deleted: DeletedArtifact | undefined = await this.deleteUnlessAttached(artifactId);

    if (!deleted) throw new NotFoundError(`Artifact '${artifactId}' does not exist`);
  }

  // NOTE: the ticket_artifacts foreign key makes Postgres refuse the delete while a ticket has the artifact
  private async deleteUnlessAttached(artifactId: string): Promise<DeletedArtifact | undefined> {
    try {
      const deleted: DeletedArtifact | undefined = await this.artifactsModel.deleteById(artifactId);

      return deleted;
    } catch (err: unknown) {
      const isAttached: boolean = isForeignKeyViolation(err);

      if (isAttached) throw new ConflictError(`Artifact '${artifactId}' is attached to a ticket`);

      throw err;
    }
  }
}
