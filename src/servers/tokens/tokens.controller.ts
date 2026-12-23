import { createTokenSchema, CreateTokenInput } from './tokens.types';
import { TokensService } from './tokens.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class TokensController {
  constructor(private readonly tokensService: TokensService) {}

  async createToken(ctx: Context): Promise<void> {
    const input: CreateTokenInput = createTokenSchema.parse(ctx.request.body);

    ctx.body = await this.tokensService.create(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  async listTokens(ctx: Context): Promise<void> {
    ctx.body = await this.tokensService.list(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async revokeToken(ctx: Context): Promise<void> {
    await this.tokensService.revoke(ctx);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
