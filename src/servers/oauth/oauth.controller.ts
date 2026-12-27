import { answerSchema, AnswerInput } from './oauth.types';
import HttpStatusCodes from 'http-status-codes';
import { OauthService } from './oauth.service';
import { Context } from 'koa';

export class OauthController {
  constructor(private readonly oauthService: OauthService) {}

  getMetadata(ctx: Context): void {
    ctx.body = this.oauthService.getMetadata();
    ctx.status = HttpStatusCodes.OK;
  }

  async authorize(ctx: Context): Promise<void> {
    const url: string | undefined = await this.oauthService.authorize(ctx);

    if (url) ctx.redirect(url);
  }

  async resume(ctx: Context): Promise<void> {
    const url: string | undefined = await this.oauthService.resume(ctx);

    if (url) ctx.redirect(url);
  }

  async serve(ctx: Context): Promise<void> {
    await this.oauthService.serve(ctx);
  }

  async getInteraction(ctx: Context): Promise<void> {
    ctx.body = await this.oauthService.getInteraction(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async answerInteraction(ctx: Context): Promise<void> {
    const input: AnswerInput = answerSchema.parse(ctx.request.body);

    ctx.body = await this.oauthService.answer(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }
}
