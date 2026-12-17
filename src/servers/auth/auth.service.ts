import { SignInResult, LoginChecks, LoginStart } from './auth.types';
import { OidcClient } from '../../integrations/oidc/oidc.client';
import { Identity, Actor, User } from '../users/users.types';
import { UsersModel } from '../users/users.model';
import { logger } from '../../helpers/logger';
import { AuthModel } from './auth.model';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class AuthService {
  constructor(
    private readonly authModel: AuthModel,
    private readonly usersModel: UsersModel,
    private readonly oidc: OidcClient,
  ) {}

  // NOTE: nothing when the provider is unreachable or forge's settings for it are wrong
  async startLogin(ctx: Context): Promise<LoginStart | undefined> {
    try {
      const start: LoginStart = await this.oidc.start();

      return start;
    } catch (err: unknown) {
      logger.error({ err, context: ctx.context }, 'Could not start a sign-in');

      return undefined;
    }
  }

  // NOTE: only an invited person, or one of ADMIN_EMAILS, gets a session
  async finishLogin(ctx: Context, checks?: LoginChecks): Promise<SignInResult> {
    if (!checks) return { problem: 'failed' };

    const identity: Identity | undefined = await this.identify(ctx, checks);

    if (!identity) return { problem: 'failed' };

    if (env.ADMIN_EMAILS.includes(identity.email))
      await this.usersModel.ensureAdmin(identity.email);

    const user: User | undefined = await this.usersModel.signIn(identity);

    if (!user) {
      logger.warn({ context: ctx.context }, 'Refused a sign-in: no invite for this account');

      return { problem: 'no_access' };
    }

    const token: string = await this.authModel.createSession(user.id);

    logger.info({ context: ctx.context, user: user.id }, 'A person signed in');

    return { token };
  }

  async getActor(token: string): Promise<Actor | undefined> {
    const actor: Actor | undefined = await this.authModel.getActor(token);

    return actor;
  }

  async signOut(token: string): Promise<void> {
    await this.authModel.deleteSession(token);
  }

  // NOTE: the person may have cancelled, or the link is old; either way they can try again
  private async identify(ctx: Context, checks: LoginChecks): Promise<Identity | undefined> {
    try {
      const identity: Identity = await this.oidc.finish(ctx.search, checks);

      return identity;
    } catch (err: unknown) {
      logger.warn({ err, context: ctx.context }, 'A sign-in failed');

      return undefined;
    }
  }
}
