import { AiProviderInput, AiCredential, SealedToken, AiProvider } from './ai-credentials.types';
import { SaveAiCredentialInput, AiCredentialList } from './ai-credentials.types';
import { hasSecretsKey, createRunCode, isRunCode } from '../../helpers/secrets';
import { SecretBinding, sealSecret, openSecret } from '../../helpers/secrets';
import { BadRequestError, ForbiddenError } from '../../helpers/errors';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { AiCredentials, LocalUser } from '../../helpers/constants';
import { AiCredentialsModel } from './ai-credentials.model';
import { Pagination } from '../../middlewares/paginate';
import { logger } from '../../helpers/logger';
import { Actor } from '../users/users.types';
import { env } from '../../helpers/env';
import { Context } from 'koa';

const LOCAL_USER: Actor = { id: LocalUser.ID, email: LocalUser.EMAIL, role: LocalUser.ROLE };

export class AiCredentialsService {
  constructor(private readonly aiCredentialsModel: AiCredentialsModel) {}

  // NOTE: off, nobody can add a plan and LiteLLM pays for every run
  isOn(): boolean {
    const isEnabled: boolean = hasSecretsKey();

    return isEnabled;
  }

  async listOwn(ctx: Context): Promise<AiCredentialList> {
    const { id: userId }: Actor = this.getPerson(ctx);

    this.assertKey();

    const pagination: Pagination = ctx.state.pagination;
    const { page, limit, offset }: Pagination = pagination;
    // NOTE: at most one for each provider, so the pages are cut here
    const all: AiCredential[] = await this.aiCredentialsModel.listOf([userId]);
    const end: number = offset + limit;
    const data: AiCredential[] = all.slice(offset, end);
    const list: AiCredentialList = { metadata: { limit, page, total: all.length }, data };

    return list;
  }

  async save(
    ctx: Context,
    { provider }: AiProviderInput,
    { token }: SaveAiCredentialInput,
  ): Promise<AiCredential> {
    const { id: userId }: Actor = this.getPerson(ctx);

    this.assertKey();

    // NOTE: never repeats what was sent, which may be another secret
    if (!AiCredentials.TOKENS[provider].test(token))
      throw new BadRequestError(
        `This is not a ${provider} token: use what \`claude setup-token\` prints`,
      );

    const sealed: SealedToken = this.seal(userId, provider, token);
    const saved: AiCredential | undefined = await this.aiCredentialsModel.save(sealed);

    if (!saved) throw new ForbiddenError('You no longer have access to forge');

    logger.info({ context: ctx.context, provider }, 'Saved the token of an AI plan');

    return saved;
  }

  async removeOwn(ctx: Context, { provider }: AiProviderInput): Promise<void> {
    const { id: userId }: Actor = this.getPerson(ctx);
    const isRemoved: boolean = await this.aiCredentialsModel.delete(userId, provider);

    if (!isRemoved) throw new NotFoundError(`You have no ${provider} plan`);

    logger.info({ context: ctx.context, provider }, 'Removed the token of an AI plan');
  }

  async listOf(userIds: string[]): Promise<AiCredential[]> {
    const credentials: AiCredential[] = await this.aiCredentialsModel.listOf(userIds);

    return credentials;
  }

  async remove(ctx: Context, { provider }: AiProviderInput): Promise<void> {
    const userId: string = ctx.params.id;
    const isRemoved: boolean = await this.aiCredentialsModel.delete(userId, provider);

    if (!isRemoved) throw new NotFoundError(`Person '${userId}' has no ${provider} plan`);

    logger.info(
      { context: ctx.context, provider, owner: userId },
      "Removed the token of a person's AI plan",
    );
  }

  // NOTE: undefined when it cannot be read: another key encrypted it, or the row was copied from someone else
  open({ user_id, provider, secret }: SealedToken): string | undefined {
    try {
      const binding: SecretBinding = this.toBinding(user_id, provider);
      const token: string = openSecret(binding, secret);

      return token;
    } catch (err: unknown) {
      logger.warn({ err, owner: user_id, provider }, 'Could not read the token of an AI plan');

      return undefined;
    }
  }

  // NOTE: proves to forge that a pod works on this run, as the pods' routes have no login
  createRunCode(runId: string): string {
    const code: string = createRunCode(AiCredentials.RUN_CODE_PURPOSE, runId);

    return code;
  }

  isRunCode(runId: string, code: string): boolean {
    const isSame: boolean = isRunCode(AiCredentials.RUN_CODE_PURPOSE, runId, code);

    return isSame;
  }

  private seal(userId: string, provider: AiProvider, token: string): SealedToken {
    const binding: SecretBinding = this.toBinding(userId, provider);
    const secret: string = sealSecret(binding, token);

    return { user_id: userId, provider, secret };
  }

  private toBinding(userId: string, provider: AiProvider): SecretBinding {
    const owner: string = `${userId}${AiCredentials.SEPARATOR}${provider}`;
    const binding: SecretBinding = { purpose: AiCredentials.SECRET_PURPOSE, owner };

    return binding;
  }

  private assertKey(): void {
    if (!this.isOn())
      throw new ConflictError('Forge takes no AI plans: AI_CREDENTIALS_KEY is not set');
  }

  // NOTE: a personal token cannot manage plans, or a leaked one could make its owner's tickets use another plan
  private getPerson(ctx: Context): Actor {
    // NOTE: without sign-in there is one plan, whoever X-User-Id names
    if (env.AUTH_DISABLED) return LOCAL_USER;

    if (ctx.state.token) throw new ForbiddenError('Manage AI plans in the UI, not with a token');

    const person: Actor = ctx.state.user;

    return person;
  }
}
