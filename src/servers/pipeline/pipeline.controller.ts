import { saveSettingsSchema, SaveSettingsInput } from '../models/models.types';
import { ModelsService } from '../models/models.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class PipelineController {
  constructor(private readonly modelsService: ModelsService) {}

  async getPipeline(ctx: Context): Promise<void> {
    ctx.body = await this.modelsService.getPipeline();
    ctx.status = HttpStatusCodes.OK;
  }

  async saveSettings(ctx: Context): Promise<void> {
    const input: SaveSettingsInput = saveSettingsSchema.parse(ctx.request.body);

    ctx.body = await this.modelsService.saveSettings(ctx, ctx.params.name, input);
    ctx.status = HttpStatusCodes.OK;
  }
}
