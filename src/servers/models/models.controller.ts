import { ModelsService } from './models.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class ModelsController {
  constructor(private readonly modelsService: ModelsService) {}

  async listModels(ctx: Context): Promise<void> {
    ctx.body = await this.modelsService.listModels();
    ctx.status = HttpStatusCodes.OK;
  }
}
