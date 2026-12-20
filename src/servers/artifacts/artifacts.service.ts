import { isForeignKeyViolation } from '../../integrations/postgres/postgres.errors';
import { CreateArtifactInput, ArtifactPage, Artifact } from './artifacts.types';
import { UpdateArtifactInput, DeletedArtifact } from './artifacts.types';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { ArtifactFilters, ArtifactList } from './artifacts.types';
import { Pagination } from '../../middlewares/paginate';
import { ArtifactsModel } from './artifacts.model';
import { Headers } from '../../helpers/constants';
import { Context } from 'koa';

export class ArtifactsService {
  constructor(private readonly artifactsModel: ArtifactsModel) {}

  async createArtifact(ctx: Context, input: CreateArtifactInput): Promise<Artifact> {
    const userId: string = ctx.get(Headers.X_USER_ID);
    const artifact: Artifact = await this.artifactsModel.create(input, userId);

    return artifact;
  }

  async updateArtifact(ctx: Context, input: UpdateArtifactInput): Promise<Artifact> {
    const artifactId: string = ctx.params.id;
    const artifact: Artifact | undefined = await this.artifactsModel.update(artifactId, input);

    if (!artifact) throw new NotFoundError(`Artifact '${artifactId}' does not exist`);

    return artifact;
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
