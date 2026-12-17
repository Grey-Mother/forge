import { SignInProblem, SignInResult, LoginChecks, LoginStart } from './auth.types';
import { clearCookie, readCookie, setCookie } from '../../helpers/cookies';
import { Common, Auth } from '../../helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { AuthService } from './auth.service';
import { env } from '../../helpers/env';
import { Context } from 'koa';

export class AuthController {
  constructor(private readonly authService: AuthService) {}

  async login(ctx: Context): Promise<void> {
    const start: LoginStart | undefined = await this.authService.startLogin(ctx);

    if (!start) {
      ctx.redirect(this.homeWith('failed'));

      return;
    }

    const { state, nonce, verifier }: LoginChecks = start.checks;
    const value: string = [state, nonce, verifier].join(Auth.SEPARATOR);

    setCookie(ctx, Auth.LOGIN_COOKIE, value, Auth.LOGIN_TTL_MS);
    ctx.redirect(start.url);
  }

  async callback(ctx: Context): Promise<void> {
    const checks: LoginChecks | undefined = this.readChecks(ctx);
    const result: SignInResult = await this.authService.finishLogin(ctx, checks);

    clearCookie(ctx, Auth.LOGIN_COOKIE);

    if ('problem' in result) {
      ctx.redirect(this.homeWith(result.problem));

      return;
    }

    setCookie(ctx, Auth.SESSION_COOKIE, result.token, Auth.SESSION_TTL_MS);
    ctx.redirect(env.PUBLIC_URL);
  }

  async logout(ctx: Context): Promise<void> {
    const token: string = readCookie(ctx, Auth.SESSION_COOKIE);

    if (token) await this.authService.signOut(token);

    clearCookie(ctx, Auth.SESSION_COOKIE);
    ctx.status = HttpStatusCodes.NO_CONTENT;
  }

  // NOTE: the UI's address, with why the sign-in did not work for it to show
  private homeWith(problem: SignInProblem): string {
    const home: URL = new URL(env.PUBLIC_URL);

    home.searchParams.set(Auth.PROBLEM_PARAMETER, problem);

    return home.href;
  }

  private readChecks(ctx: Context): LoginChecks | undefined {
    const value: string = readCookie(ctx, Auth.LOGIN_COOKIE);

    if (value === Common.EMPTY_STRING) return undefined;

    const [state, nonce, verifier]: string[] = value.split(Auth.SEPARATOR);
    const checks: LoginChecks = { state, nonce, verifier };

    return checks;
  }
}
