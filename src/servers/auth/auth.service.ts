import { SignInProblem, LoginChecks, LoginStart, SignInStep } from './auth.types';
import { OidcClient } from '../../integrations/oidc/oidc.client';
import { Identity, Actor, User } from '../users/users.types';
import { NotFoundError } from '../../helpers/errors';
import { UsersModel } from '../users/users.model';
import { Auth } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { isSent } from '../../helpers/utils';
import { AuthModel } from './auth.model';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class AuthService {
  constructor(
    private readonly authModel: AuthModel,
    private readonly usersModel: UsersModel,
    private readonly oidc: OidcClient,
  ) {}

  // NOTE: back to the UI when the provider is unreachable or forge's settings for it are wrong
  async startLogin(ctx: Context): Promise<SignInStep> {
    this.checkSignInOn();

    try {
      const { url, checks }: LoginStart = await this.oidc.start();
      const cookie: string = this.toCookie(checks);
      const step: SignInStep = { url, cookie };

      return step;
    } catch (err: unknown) {
      logger.error({ err, context: ctx.context }, 'Could not start a sign-in');

      const failed: SignInStep = this.toHomeWith('failed');

      return failed;
    }
  }

  // NOTE: only an invited person, or one of ADMIN_EMAILS, gets a session
  async finishLogin(ctx: Context, loginCookie: string): Promise<SignInStep> {
    this.checkSignInOn();

    const identity: Identity | undefined = await this.identify(ctx, loginCookie);

    if (!identity) {
      const failed: SignInStep = this.toHomeWith('failed');

      return failed;
    }

    if (env.ADMIN_EMAILS.includes(identity.email)) await this.usersModel.ensureAdmin(identity);

    const user: User | undefined = await this.usersModel.signIn(identity);

    if (!user) {
      await this.logRefusal(ctx, identity);

      const refused: SignInStep = this.toHomeWith('no_access');

      return refused;
    }

    const { id, role }: User = user;
    const token: string = await this.authModel.createSession(id);
    const signedIn: SignInStep = { url: env.PUBLIC_URL, cookie: token };

    // NOTE: the role too, as ADMIN_EMAILS may just have made this person an admin
    logger.info({ context: ctx.context, user: id, role }, 'A person signed in');

    return signedIn;
  }

  async getActor(token: string): Promise<Actor | undefined> {
    const actor: Actor | undefined = await this.authModel.getActor(token);

    return actor;
  }

  async signOut(token: string): Promise<void> {
    await this.authModel.deleteSession(token);
  }

  private checkSignInOn(): void {
    if (env.AUTH_DISABLED) throw new NotFoundError('Sign-in is off: AUTH_DISABLED is true');
  }

  // NOTE: the person may have cancelled, or the link is old; either way they can try again
  private async identify(ctx: Context, loginCookie: string): Promise<Identity | undefined> {
    if (!isSent(loginCookie)) return undefined;

    try {
      const checks: LoginChecks = this.toChecks(loginCookie);
      const identity: Identity = await this.oidc.finish(ctx.search, checks);

      return identity;
    } catch (err: unknown) {
      logger.warn({ err, context: ctx.context }, 'A sign-in failed');

      return undefined;
    }
  }

  // NOTE: the two need different fixes: an invite, or the steps of the README for a changed account
  private async logRefusal(ctx: Context, { email }: Identity): Promise<void> {
    const invited: User | undefined = await this.usersModel.getInvited(email);
    const { context }: Context = ctx;

    if (!invited) {
      logger.warn({ context }, 'Refused a sign-in: no invite for this account');

      return;
    }

    logger.warn(
      { context, user: invited.id },
      'Refused a sign-in: not the account this person first signed in with',
    );
  }

  // NOTE: the UI's address, with why the sign-in did not work for it to show
  private toHomeWith(problem: SignInProblem): SignInStep {
    const { href: url }: URL = new URL(`?${Auth.PROBLEM_PARAMETER}=${problem}`, env.PUBLIC_URL);
    const step: SignInStep = { url };

    return step;
  }

  private toCookie({ state, nonce, verifier }: LoginChecks): string {
    const cookie: string = [state, nonce, verifier].join(Auth.SEPARATOR);

    return cookie;
  }

  private toChecks(loginCookie: string): LoginChecks {
    const [state, nonce, verifier]: string[] = loginCookie.split(Auth.SEPARATOR);
    const checks: LoginChecks = { state, nonce, verifier };

    return checks;
  }
}
