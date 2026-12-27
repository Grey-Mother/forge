import {
  CreateTokenInput,
  CreatedToken,
  TokenActor,
  TokenOwner,
  TokenList,
  Token,
} from './tokens.types';
import { ForbiddenError, ConflictError, NotFoundError, toLoggable } from '../../helpers/errors';
import { isPersonalToken, toActor, can } from '../../helpers/utils';
import { ROLES, Actor, Role } from '../users/users.types';
import { OauthModel } from '../oauth/oauth.model';
import { Tokens } from '../../helpers/constants';
import { ACCESS_ROLES } from './tokens.types';
import { logger } from '../../helpers/logger';
import { TokensModel } from './tokens.model';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class TokensService {
  constructor(
    private readonly tokensModel: TokensModel,
    private readonly oauthModel: OauthModel,
  ) {}

  async create(ctx: Context, input: CreateTokenInput): Promise<CreatedToken> {
    const person: Actor = this.getPerson(ctx);

    // NOTE: refused here, so nobody gets a token that starts to approve only once they are promoted. One made as
    // an approver stops with a demotion, and approves again if they are made an approver again
    if (input.access === 'approve' && !can(person, 'gates:decide'))
      throw new ForbiddenError(`Your role, ${person.role}, cannot approve, so its tokens cannot`);

    const created: CreatedToken | undefined = await this.tokensModel.create(person.id, input);

    if (!created) throw new ForbiddenError('You no longer have access to forge');

    const { id: token_id, access }: CreatedToken = created;

    logger.info({ context: ctx.context, token_id, access }, 'Created a personal token');

    return created;
  }

  async list(ctx: Context): Promise<TokenList> {
    const { id: userId }: Actor = this.getPerson(ctx);
    const lists: Token[][] = await Promise.all([
      this.tokensModel.list(userId),
      this.oauthModel.list(userId),
    ]);

    const data: Token[] = lists.flat().toSorted((a, b) => b.created.localeCompare(a.created));
    const list: TokenList = { data };

    return list;
  }

  async revoke(ctx: Context): Promise<void> {
    const { id: userId }: Actor = this.getPerson(ctx);
    const tokenId: string = ctx.params.id;
    const revoked: boolean[] = await Promise.all([
      this.tokensModel.delete(userId, tokenId),
      this.oauthModel.disconnect(userId, tokenId),
    ]);

    if (!revoked.some(Boolean)) throw new NotFoundError(`Token '${tokenId}' does not exist`);

    logger.info({ context: ctx.context, token_id: tokenId }, 'Revoked a token');
  }

  // NOTE: who a token acts as: its owner, with the lower of their role and what the token allows
  async getActor(token: string): Promise<TokenActor | undefined> {
    const store: TokensModel | OauthModel = isPersonalToken(token)
      ? this.tokensModel
      : this.oauthModel;

    const owner: TokenOwner | undefined = await store.getOwner(token);

    if (!owner) return undefined;

    const { access, token_id: tokenId, last_used, ...person }: TokenOwner = owner;
    const actor: Actor = toActor(person);
    const most: Role = ACCESS_ROLES[access];
    const isCapped: boolean = ROLES.indexOf(actor.role) > ROLES.indexOf(most);
    const capped: Actor = isCapped ? { ...actor, role: most } : actor;

    if (Date.now() - (last_used ?? 0) > Tokens.LAST_USED_MS) await this.touch(store, tokenId);

    return { actor: capped, tokenId };
  }

  // NOTE: only says when a token was used, so a write that fails must not fail the request
  private async touch(store: TokensModel | OauthModel, tokenId: string): Promise<void> {
    try {
      await store.touch(tokenId);
    } catch (err: unknown) {
      logger.warn(
        { err: toLoggable(err), token_id: tokenId },
        'Could not save when a token was used',
      );
    }
  }

  // NOTE: a token cannot make more tokens, or a leaked one would outlive its revoke
  private getPerson(ctx: Context): Actor {
    if (env.AUTH_DISABLED)
      throw new ConflictError('Sign-in is off: AUTH_DISABLED is true, so no token is needed');

    if (ctx.state.token) throw new ForbiddenError('Manage tokens in the UI, not with a token');

    const person: Actor = ctx.state.user;

    return person;
  }
}
