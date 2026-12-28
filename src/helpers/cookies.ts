import { Common, Auth } from './constants';
import { Context } from 'koa';
import { env } from './env';

function isSecure(): boolean {
  const secure: boolean = env.PUBLIC_URL.startsWith(Common.HTTPS_PROTOCOL);

  return secure;
}

export function toName(name: string): string {
  const prefixed: string = isSecure() ? `${Auth.SECURE_PREFIX}${name}` : name;

  return prefixed;
}

export function readCookie(ctx: Context, name: string): string {
  const cookie: string = toName(name);
  const value: string = ctx.cookies.get(cookie) ?? Common.EMPTY_STRING;

  return value;
}

// NOTE: lax, not strict, or the browser would not send it on the way back from the provider
export function setCookie(ctx: Context, name: string, value: string, maxAge: number): void {
  const secure: boolean = isSecure();
  const cookie: string = toName(name);

  // NOTE: TLS ends before forge, which would otherwise refuse to send a secure cookie over http
  ctx.cookies.secure = secure;
  ctx.cookies.set(cookie, value, {
    secure,
    maxAge,
    httpOnly: true,
    sameSite: 'lax',
    path: '/',
    overwrite: true,
  });
}

export function clearCookie(ctx: Context, name: string): void {
  setCookie(ctx, name, Common.EMPTY_STRING, 0);
}
