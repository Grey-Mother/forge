import { CreateArtifactInput, UpdateArtifactInput, ArtifactFilters } from './artifacts.types';
import { BadRequestError, ForbiddenError, ConflictError } from '../../helpers/errors';
import { isForeignKeyViolation } from '../../integrations/postgres/postgres.errors';
import { DeletedArtifact, ArtifactSummary, ArtifactList } from './artifacts.types';
import { ArtifactPage, ImageContent, Artifact } from './artifacts.types';
import { toImageContent, isImage, can } from '../../helpers/utils';
import { Artifacts, Headers } from '../../helpers/constants';
import { Pagination } from '../../middlewares/paginate';
import { NotFoundError } from '../../helpers/errors';
import { ArtifactsModel } from './artifacts.model';
import { Actor } from '../users/users.types';
import { Context } from 'koa';

export class ArtifactsService {
  constructor(private readonly artifactsModel: ArtifactsModel) {}

  async createArtifact(ctx: Context, input: CreateArtifactInput): Promise<Artifact> {
    const userId: string = ctx.get(Headers.X_USER_ID);

    this.checkImage(input);

    const artifact: Artifact = await this.artifactsModel.create(input, userId);

    return artifact;
  }

  async updateArtifact(ctx: Context, input: UpdateArtifactInput): Promise<Artifact> {
    const artifactId: string = ctx.params.id;

    await this.checkUngated(ctx, artifactId);
    await this.checkNewContent(artifactId, input);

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

  // NOTE: the agents of a ticket whose risk opens no gate read its artifacts, so changing one needs risks:ungate
  private async checkUngated(ctx: Context, artifactId: string): Promise<void> {
    const user: Actor = ctx.state.user;

    if (can(user, 'risks:ungate')) return;

    const level: string | undefined = await this.artifactsModel.findUngatedRisk(artifactId);

    if (!level) return;

    const message: string = `Your role, ${user.role}, cannot change an artifact of a ticket with risk ${level}: nobody would approve the ticket before it merges`;

    throw new ForbiddenError(message);
  }

  private checkImage({ type, image, content }: CreateArtifactInput): void {
    if (!isImage(type)) {
      if (image) throw new BadRequestError('Only an artifact of type image can have image');

      return;
    }

    if (!image)
      throw new BadRequestError(
        'An artifact of type image needs image: its stage, screen and size',
      );

    this.checkImageContent(content);
  }

  // NOTE: an id that no artifact has passes: the update then finds nothing, which is the 404
  private async checkNewContent(
    artifactId: string,
    { content }: UpdateArtifactInput,
  ): Promise<void> {
    if (content === undefined) return;

    const [artifact]: ArtifactSummary[] = await this.artifactsModel.listSummariesByIds([
      artifactId,
    ]);

    if (artifact && isImage(artifact.type)) this.checkImageContent(content);
  }

  // NOTE: the first bytes only, which tell an SVG or a GIF named as a PNG; they do not prove the image is whole
  private checkImageContent(content: string): void {
    const image: ImageContent | undefined = toImageContent(content);

    if (!image)
      throw new BadRequestError(
        'An image must be a PNG, JPEG or WebP as a base64 data URL, such as data:image/png;base64,...',
      );

    const { mimeType, data }: ImageContent = image;
    const { NAME, START }: { NAME: string; START: RegExp } = Artifacts.IMAGE_FORMATS[mimeType];
    const bytes: Buffer = Buffer.from(data, 'base64');
    const start: string = bytes.subarray(0, Artifacts.IMAGE_START_BYTES).toString('hex');

    if (!this.isBase64(data, bytes) || !START.test(start))
      throw new BadRequestError(`The content is not a valid ${NAME}`);
  }

  // NOTE: Buffer.from skips what is not base64, so only valid base64 comes back the same
  private isBase64(data: string, bytes: Buffer): boolean {
    const isSame: boolean = bytes.toString('base64') === data;

    return isSame;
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
