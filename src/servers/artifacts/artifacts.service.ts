import { isForeignKeyViolation } from '../../integrations/postgres/postgres.errors';
import { isUniqueViolation } from '../../integrations/postgres/postgres.errors';
import { CreateArtifactInput, ArtifactPage, Artifact } from './artifacts.types';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { ArtifactFilters, ArtifactList } from './artifacts.types';
import { Pagination } from '../../middlewares/paginate';
import { DeletedArtifact } from './artifacts.types';
import { ArtifactsModel } from './artifacts.model';
import { Headers } from '../../helpers/constants';
import { Context } from 'koa';

export class ArtifactsService {
  constructor(private readonly artifactsModel: ArtifactsModel) {}

  // NOTE: external, for the API: a taken url is a 409 (run reports reuse it, see ArtifactsModel.createOrGet)
  async createArtifact(ctx: Context, input: CreateArtifactInput): Promise<Artifact> {
    try {
      const userId: string = ctx.get(Headers.X_USER_ID);
      const artifact: Artifact = await this.artifactsModel.create(input, userId);

      return artifact;
    } catch (err: unknown) {
      const isTaken: boolean = isUniqueViolation(err);

      if (isTaken) throw new ConflictError('An artifact with this url already exists');

      throw err;
    }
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
