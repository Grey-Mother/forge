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

  // NOTE: the insert goes first, so the unique constraint settles parallel creates of one url
  async createArtifact(ctx: Context, input: CreateArtifactInput): Promise<CreatedArtifact> {
    const userId: string = ctx.get(Headers.X_USER_ID);
    const saved: Artifact | undefined = await this.artifactsModel.create(input, userId);

    if (saved) return { artifact: saved, created: true };

    const existing: Artifact | undefined = await this.artifactsModel.getByUrl(input.url);

    // NOTE: only when the artifact was deleted between the insert and the read; a retry creates it
    if (!existing) throw new Error(`Artifact with url '${input.url}' was deleted during create`);

    return { artifact: existing, created: false };
  }

  async getArtifactById(ctx: Context): Promise<Artifact> {
    const artifactId: string = ctx.params.id;
    const artifact: Artifact | undefined = await this.artifactsModel.getById(artifactId);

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
    const attached: boolean = await this.artifactsModel.isAttached(artifactId);

    if (attached) throw new ConflictError(`Artifact '${artifactId}' is attached to a ticket`);

    const deleted: DeletedArtifact | undefined = await this.artifactsModel.deleteById(artifactId);

    if (!deleted) throw new NotFoundError(`Artifact '${artifactId}' does not exist`);
  }
}
