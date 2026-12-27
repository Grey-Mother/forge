import { AiProviderInput, AiCredential, SealedToken, AiProvider } from './ai-credentials.types';
import { SaveAiCredentialInput, AiCredentialList } from './ai-credentials.types';
import { BadRequestError, ForbiddenError } from '../../helpers/errors';
import { createDecipheriv, createCipheriv, randomBytes } from 'crypto';
import { DecipherGCM, createHmac, CipherGCM, hkdfSync } from 'crypto';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { AiCredentialsModel } from './ai-credentials.model';
import { Pagination } from '../../middlewares/paginate';
import { AiCredentials } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { Actor } from '../users/users.types';
import { timingSafeEqual } from 'crypto';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class AiCredentialsService {
  constructor(private readonly aiCredentialsModel: AiCredentialsModel) {}

  // NOTE: off, nobody can add a plan and LiteLLM pays for every run
  isOn(): boolean {
    const isEnabled: boolean = Boolean(env.AI_CREDENTIALS_KEY) && !env.AUTH_DISABLED;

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
      const sealed: Buffer = Buffer.from(secret, AiCredentials.SECRET_ENCODING);
      const tagEnd: number = AiCredentials.IV_BYTES + AiCredentials.TAG_BYTES;
      const iv: Buffer = sealed.subarray(0, AiCredentials.IV_BYTES);
      const tag: Buffer = sealed.subarray(AiCredentials.IV_BYTES, tagEnd);
      const encrypted: Buffer = sealed.subarray(tagEnd);
      const owner: Buffer = this.toOwner(user_id, provider);
      const key: Buffer = this.deriveKey(AiCredentials.SECRET_PURPOSE);
      const decipher: DecipherGCM = createDecipheriv(AiCredentials.CIPHER, key, iv, {
        authTagLength: AiCredentials.TAG_BYTES,
      });

      decipher.setAAD(owner).setAuthTag(tag);

      const opened: Buffer[] = [decipher.update(encrypted), decipher.final()];
      const token: string = Buffer.concat(opened).toString();

      return token;
    } catch (err: unknown) {
      logger.warn({ err, owner: user_id, provider }, 'Could not read the token of an AI plan');

      return undefined;
    }
  }

  // NOTE: proves to forge that a pod works on this run, as the pods' routes have no login
  createRunCode(runId: string): string {
    const key: Buffer = this.deriveKey(AiCredentials.RUN_CODE_PURPOSE);
    const code: string = createHmac(AiCredentials.DIGEST, key)
      .update(runId)
      .digest(AiCredentials.RUN_CODE_ENCODING);

    return code;
  }

  isRunCode(runId: string, code: string): boolean {
    const sent: Buffer = Buffer.from(code);
    const expectedCode: string = this.createRunCode(runId);
    const expected: Buffer = Buffer.from(expectedCode);
    // NOTE: timingSafeEqual throws on buffers of different lengths
    const isSame: boolean = sent.length === expected.length && timingSafeEqual(sent, expected);

    return isSame;
  }

  private seal(userId: string, provider: AiProvider, token: string): SealedToken {
    const iv: Buffer = randomBytes(AiCredentials.IV_BYTES);
    const owner: Buffer = this.toOwner(userId, provider);
    const key: Buffer = this.deriveKey(AiCredentials.SECRET_PURPOSE);
    const cipher: CipherGCM = createCipheriv(AiCredentials.CIPHER, key, iv, {
      authTagLength: AiCredentials.TAG_BYTES,
    });

    cipher.setAAD(owner);

    const chunks: Buffer[] = [cipher.update(token), cipher.final()];
    const encrypted: Buffer = Buffer.concat(chunks);
    const parts: Buffer[] = [iv, cipher.getAuthTag(), encrypted];
    const secret: string = Buffer.concat(parts).toString(AiCredentials.SECRET_ENCODING);

    return { user_id: userId, provider, secret };
  }

  // NOTE: bound into the encryption, so a row copied to someone else cannot be read
  private toOwner(userId: string, provider: AiProvider): Buffer {
    const owner: Buffer = Buffer.from(`${userId}${AiCredentials.SEPARATOR}${provider}`);

    return owner;
  }

  private deriveKey(purpose: string): Buffer {
    const master: string | undefined = env.AI_CREDENTIALS_KEY;

    if (!master) throw new Error('AI_CREDENTIALS_KEY is not set');

    const secret: Buffer = Buffer.from(master, AiCredentials.KEY_ENCODING);
    const salt: Buffer = Buffer.alloc(0);
    const derived: ArrayBuffer = hkdfSync(
      AiCredentials.DIGEST,
      secret,
      salt,
      purpose,
      AiCredentials.KEY_BYTES,
    );

    const key: Buffer = Buffer.from(derived);

    return key;
  }

  private assertKey(): void {
    if (!this.isOn())
      throw new ConflictError('Forge takes no AI plans: AI_CREDENTIALS_KEY is not set');
  }

  // NOTE: a personal token cannot manage plans, or a leaked one could make its owner's tickets use another plan
  private getPerson(ctx: Context): Actor {
    if (env.AUTH_DISABLED)
      throw new ConflictError('Sign-in is off: AUTH_DISABLED is true, so nobody has an AI plan');

    if (ctx.state.token) throw new ForbiddenError('Manage AI plans in the UI, not with a token');

    const person: Actor = ctx.state.user;

    return person;
  }
}
