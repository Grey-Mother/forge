import { saveAiCredentialSchema, SaveAiCredentialInput } from './ai-credentials.types';
import { aiProviderSchema, AiProviderInput } from './ai-credentials.types';
import { AiCredentialsService } from './ai-credentials.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class AiCredentialsController {
  constructor(private readonly aiCredentialsService: AiCredentialsService) {}

  async listOwn(ctx: Context): Promise<void> {
    ctx.body = await this.aiCredentialsService.listOwn(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async save(ctx: Context): Promise<void> {
    const params: AiProviderInput = aiProviderSchema.parse(ctx.params);
    const input: SaveAiCredentialInput = saveAiCredentialSchema.parse(ctx.request.body);

    ctx.body = await this.aiCredentialsService.save(ctx, params, input);
    ctx.status = HttpStatusCodes.OK;
  }

  async removeOwn(ctx: Context): Promise<void> {
    const params: AiProviderInput = aiProviderSchema.parse(ctx.params);

    await this.aiCredentialsService.removeOwn(ctx, params);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }

  async remove(ctx: Context): Promise<void> {
    const params: AiProviderInput = aiProviderSchema.parse(ctx.params);

    await this.aiCredentialsService.remove(ctx, params);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
