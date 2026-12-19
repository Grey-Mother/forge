import { createArtifactSchema, CreateArtifactInput } from './artifacts.types';
import { updateArtifactSchema, UpdateArtifactInput } from './artifacts.types';
import { artifactFiltersSchema, ArtifactFilters } from './artifacts.types';
import { ArtifactsService } from './artifacts.service';
import HttpStatusCodes from 'http-status-codes';
import { Artifact } from './artifacts.types';
import { Context } from 'koa';

export class ArtifactsController {
  constructor(private readonly artifactsService: ArtifactsService) {}

  async createArtifact(ctx: Context): Promise<void> {
    const input: CreateArtifactInput = createArtifactSchema.parse(ctx.request.body);
    const artifact: Artifact = await this.artifactsService.createArtifact(ctx, input);

    ctx.body = artifact;
    ctx.status = HttpStatusCodes.CREATED;
  }

  async updateArtifact(ctx: Context): Promise<void> {
    ctx.context.artifact_id = ctx.params.id;

    const input: UpdateArtifactInput = updateArtifactSchema.parse(ctx.request.body);
    const artifact: Artifact = await this.artifactsService.updateArtifact(ctx, input);

    ctx.body = artifact;
    ctx.status = HttpStatusCodes.OK;
  }

  async listArtifacts(ctx: Context): Promise<void> {
    const filters: ArtifactFilters = artifactFiltersSchema.parse(ctx.query);

    ctx.body = await this.artifactsService.listArtifacts(ctx, filters);
    ctx.status = HttpStatusCodes.OK;
  }

  getArtifactById(ctx: Context): void {
    ctx.body = ctx.state.artifact;
    ctx.status = HttpStatusCodes.OK;
  }

  async deleteArtifactById(ctx: Context): Promise<void> {
    ctx.context.artifact_id = ctx.params.id;

    await this.artifactsService.deleteArtifactById(ctx);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
