import HttpStatusCodes from 'http-status-codes';
import { HooksService } from './hooks.service';
import { Context } from 'koa';

export class HooksController {
  constructor(private readonly hooksService: HooksService) {}

  async receiveGitHub(ctx: Context): Promise<void> {
    await this.hooksService.receiveGitHub(ctx);

    ctx.status = HttpStatusCodes.OK;
  }
}
