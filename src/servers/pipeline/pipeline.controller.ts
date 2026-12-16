import { PipelineService } from './pipeline.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class PipelineController {
  constructor(private readonly pipelineService: PipelineService) {}

  getPipeline(ctx: Context): void {
    ctx.body = this.pipelineService.getPipeline();
    ctx.status = HttpStatusCodes.OK;
  }
}
