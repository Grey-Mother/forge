import { CreateArtifactInput, createArtifactSchema } from './artifacts.types';
import { ArtifactFilters, artifactFiltersSchema } from './artifacts.types';
import { ArtifactsService } from './artifacts.service';
import { CreatedArtifact } from './artifacts.types';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class ArtifactsController {
  constructor(private readonly artifactsService: ArtifactsService) {}

  async createArtifact(ctx: Context): Promise<void> {
    const input: CreateArtifactInput = createArtifactSchema.parse(ctx.request.body);
    const { artifact, created }: CreatedArtifact = await this.artifactsService.createArtifact(
      ctx,
      input,
    );

    ctx.body = artifact;
    ctx.status = created ? HttpStatusCodes.CREATED : HttpStatusCodes.OK;
  }

  async listArtifacts(ctx: Context): Promise<void> {
    const filters: ArtifactFilters = artifactFiltersSchema.parse(ctx.query);

    ctx.body = await this.artifactsService.listArtifacts(ctx, filters);
    ctx.status = HttpStatusCodes.OK;
  }

  async getArtifactById(ctx: Context): Promise<void> {
    ctx.context.artifact_id = ctx.params.id;

    ctx.body = await this.artifactsService.getArtifactById(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async deleteArtifactById(ctx: Context): Promise<void> {
    ctx.context.artifact_id = ctx.params.id;

    await this.artifactsService.deleteArtifactById(ctx);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
