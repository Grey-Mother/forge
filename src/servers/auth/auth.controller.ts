import { clearCookie, readCookie, setCookie } from '../../helpers/cookies';
import HttpStatusCodes from 'http-status-codes';
import { Auth } from '../../helpers/constants';
import { AuthService } from './auth.service';
import { SignInStep } from './auth.types';
import { Context } from 'koa';

export class AuthController {
  constructor(private readonly authService: AuthService) {}

  async login(ctx: Context): Promise<void> {
    const { url, cookie }: SignInStep = await this.authService.startLogin(ctx);

    if (cookie) setCookie(ctx, Auth.LOGIN_COOKIE, cookie, Auth.LOGIN_TTL_MS);

    ctx.redirect(url);
  }

  async callback(ctx: Context): Promise<void> {
    const checks: string = readCookie(ctx, Auth.LOGIN_COOKIE);
    const { url, cookie }: SignInStep = await this.authService.finishLogin(ctx, checks);

    clearCookie(ctx, Auth.LOGIN_COOKIE);

    if (cookie) setCookie(ctx, Auth.SESSION_COOKIE, cookie, Auth.SESSION_TTL_MS);

    ctx.redirect(url);
  }

  async logout(ctx: Context): Promise<void> {
    const token: string = readCookie(ctx, Auth.SESSION_COOKIE);

    if (token) await this.authService.signOut(token);

    clearCookie(ctx, Auth.SESSION_COOKIE);
    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
