import { Role } from '../../src/servers/users/users.types';
import { buildPipeline } from '../utils/builders';
import { TokenAccess, CreatedToken, Token } from '../../src/servers/tokens/tokens.types';
import { SignInForge, SignedIn } from '../utils/sign-in';
import { buildSignInApp, signInSettings } from '../utils/sign-in-app';
import { OidcFake } from '../utils/oidc';
import Koa, { Middleware, Context, Next } from 'koa';
import HttpStatusCodes from 'http-status-codes';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import { vi } from 'vitest';
import DB from '../utils/db';
import { Pool } from 'pg';
import { bearer } from '../utils/sign-in';

const signIn: Record<string, unknown> = vi.hoisted(() => ({}));

// NOTE: the running app has sign-in off (.env), so these tests serve their own with it on
vi.mock('../../src/helpers/env', async (importOriginal) => {
  const { env: loaded }: { env: object } = await importOriginal();
  const env: object = Object.assign(signIn, loaded, { AUTH_DISABLED: false, LOG_LEVEL: 'silent' });

  return { env };
});

// NOTE: it looks for the package.json of the program that loaded it, which vitest has not
vi.mock('prometheus-api-metrics', () => ({
  koaMiddleware: (): Middleware => (_ctx: Context, next: Next) => next(),
}));

describe('Personal tokens', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });

  interface Answer {
    status: number;
    body: unknown;
  }

  function answerOf({ status, data }: AxiosResponse): Answer {
    const answer: Answer = { status, body: data };

    return answer;
  }

  beforeAll(async function () {
    Object.assign(signIn, await signInSettings(provider, forge));

    const app: Koa = await buildSignInApp(pool, buildPipeline());

    await forge.start(app);
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  const invalid: Answer = {
    status: HttpStatusCodes.UNAUTHORIZED,
    body: { description: 'This token expired or was revoked: create a new one in Settings' },
  };

  it('should show the token once, and list it without', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const { token, ...saved }: CreatedToken = await forge.createToken(headers);
    const list: AxiosResponse = await forge.client.get('v1/users/me/tokens', { headers });
    const days: number = (Date.parse(saved.expires) - Date.parse(saved.created)) / 86_400_000;

    expect(token).toMatch(/^forge_[\w-]{43}$/);
    expect(days).toBe(90);
    expect(answerOf(list)).toEqual({ status: HttpStatusCodes.OK, body: { data: [saved] } });
  });

  it.each<{ role: Role; access: TokenAccess; acts: Role }>([
    { role: 'viewer', access: 'write', acts: 'viewer' },
    { role: 'member', access: 'write', acts: 'member' },
    { role: 'approver', access: 'write', acts: 'member' },
    { role: 'admin', access: 'write', acts: 'member' },
    { role: 'admin', access: 'read', acts: 'viewer' },
    { role: 'approver', access: 'approve', acts: 'approver' },
    { role: 'admin', access: 'approve', acts: 'approver' },
  ])(
    'should act as a $acts for a $role with $access access',
    async function ({ role, access, acts }) {
      const { user, headers }: SignedIn = await forge.signInWith(role);
      const { token }: CreatedToken = await forge.createToken(headers, access);
      const me: AxiosResponse = await forge.getMe(bearer(token));

      expect(me.data).toMatchObject({ email: user.email, role: acts });
    },
  );

  it('should end a token after the days that were asked for, and only allow a listed number', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const create = (expires_in_days: number): Promise<AxiosResponse> =>
      forge.client.post('v1/users/me/tokens', { name: 'x', expires_in_days }, { headers });

    const { data }: AxiosResponse<CreatedToken> = await create(7);
    const refused: AxiosResponse = await create(365);
    const days: number = (Date.parse(data.expires) - Date.parse(data.created)) / 86_400_000;

    expect(days).toBe(7);
    expect(refused.status).toBe(HttpStatusCodes.BAD_REQUEST);
  });

  it('should tell when a token was last used, and nothing before its first use', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const { token }: CreatedToken = await forge.createToken(headers);
    const read = async (): Promise<Token> => {
      const list: AxiosResponse = await forge.client.get('v1/users/me/tokens', { headers });
      const [saved]: Token[] = list.data.data;

      return saved;
    };

    const before: Token = await read();

    await forge.getMe(bearer(token));

    const { last_used }: Token = await read();

    expect(before).not.toHaveProperty('last_used');
    expect(Date.now() - Date.parse(String(last_used))).toBeLessThan(60_000);
  });

  it('should not let a member create a token that approves', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const response: AxiosResponse = await forge.client.post(
      'v1/users/me/tokens',
      { name: 'x', access: 'approve' },
      { headers },
    );

    expect(answerOf(response)).toEqual({
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: 'Your role, member, cannot approve, so its tokens cannot' },
    });
  });

  it('should stop approving with a token once its owner is no approver', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('approver');
    const { token }: CreatedToken = await forge.createToken(headers, 'approve');

    await forge.updateUser(user.id, { role: 'member' });

    const me: AxiosResponse = await forge.getMe(bearer(token));

    expect(me.data.role).toBe('member');
  });

  it("should refuse to decide a gate with an admin's token that has no approve access", async function () {
    const { headers }: SignedIn = await forge.signInWith('admin');
    const { token }: CreatedToken = await forge.createToken(headers);
    const response: AxiosResponse = await forge.client.patch(
      `v1/gates/${randomUUID()}`,
      { status: 'approved' },
      { headers: bearer(token) },
    );

    expect(answerOf(response)).toEqual({
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: 'Your role, member, cannot do this' },
    });
  });

  it("should say the name of the token's owner, and not let it change that", async function () {
    const { person, headers }: SignedIn = await forge.signInWith('member');
    const { token }: CreatedToken = await forge.createToken(headers, 'read');
    const renamed: AxiosResponse = await forge.client.patch(
      'v1/users/me',
      { nickname: 'Someone' },
      { headers: bearer(token) },
    );

    const me: AxiosResponse = await forge.getMe(bearer(token));

    expect(renamed.status).toBe(HttpStatusCodes.FORBIDDEN);
    expect(me.data).toMatchObject({ name: person.name });
    expect(me.data).not.toHaveProperty('nickname');
  });

  it('should not let a token make, list or revoke tokens', async function () {
    const { headers }: SignedIn = await forge.signInWith('admin');
    const { id, token }: CreatedToken = await forge.createToken(headers);
    const url: string = 'v1/users/me/tokens';
    const answers: AxiosResponse[] = await Promise.all([
      forge.client.post(url, { name: 'more' }, { headers: bearer(token) }),
      forge.client.get(url, { headers: bearer(token) }),
      forge.client.delete(`${url}/${id}`, { headers: bearer(token) }),
    ]);

    expect(answers.map(({ status }) => status)).toEqual([403, 403, 403]);
  });

  it('should stop taking a token once its owner revokes it, and nobody else can', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const other: SignedIn = await forge.signInWith('admin');
    const { id, token }: CreatedToken = await forge.createToken(headers);
    const url: string = `v1/users/me/tokens/${id}`;
    const theirs: AxiosResponse = await forge.client.delete(url, { headers: other.headers });
    const still: AxiosResponse = await forge.getMe(bearer(token));
    const revoked: AxiosResponse = await forge.client.delete(url, { headers });
    const after: AxiosResponse = await forge.getMe(bearer(token));

    expect(theirs.status).toBe(HttpStatusCodes.NOT_FOUND);
    expect(still.status).toBe(HttpStatusCodes.OK);
    expect(revoked.status).toBe(HttpStatusCodes.NO_CONTENT);
    expect(answerOf(after)).toEqual(invalid);
  });

  it('should refuse an expired token, and still list it', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('member');
    const { id, token }: CreatedToken = await forge.createToken(headers);

    await DB.expireTokens(user.id);

    const me: AxiosResponse = await forge.getMe(bearer(token));
    const list: AxiosResponse<{ data: Token[] }> = await forge.client.get('v1/users/me/tokens', {
      headers,
    });

    expect(answerOf(me)).toEqual(invalid);
    expect(list.data.data.map((listed) => listed.id)).toEqual([id]);
  });

  it('should end the tokens of a person it removes, also once they are back', async function () {
    const { person, user, headers }: SignedIn = await forge.signInWith('member');
    const { token }: CreatedToken = await forge.createToken(headers);

    await forge.updateUser(user.id, { status: 'disabled' });

    const removed: AxiosResponse = await forge.getMe(bearer(token));

    await forge.updateUser(user.id, { status: 'active' });
    await forge.signIn(person);

    const back: AxiosResponse = await forge.getMe(bearer(token));

    expect(answerOf(removed)).toEqual(invalid);
    expect(answerOf(back)).toEqual(invalid);
  });

  it('should not save a token for a person whose removal commits meanwhile', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('member');
    const commit: () => Promise<void> = await DB.startRemoval(user.id);
    const saving: Promise<AxiosResponse> = forge.client.post(
      'v1/users/me/tokens',
      { name: 'my laptop' },
      { headers },
    );

    // NOTE: long enough for the save to reach the lock
    await new Promise((resolve) => setTimeout(resolve, 200));
    await commit();

    const saved: AxiosResponse = await saving;

    expect(answerOf(saved)).toEqual({
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: 'You no longer have access to forge' },
    });
  });
});
