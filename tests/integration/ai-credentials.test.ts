import { AiCredential } from '../../src/servers/ai-credentials/ai-credentials.types';
import { buildSignInApp, signInSettings } from '../utils/sign-in-app';
import { CreatedToken } from '../../src/servers/tokens/tokens.types';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { SignInForge, SignedIn, bearer } from '../utils/sign-in';
import { buildPipeline, buildAiToken } from '../utils/builders';
import { User } from '../../src/servers/users/users.types';
import { LocalUser } from '../../src/helpers/constants';
import Koa, { Middleware, Context, Next } from 'koa';
import HttpStatusCodes from 'http-status-codes';
import { OidcFake } from '../utils/oidc';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import DB from '../utils/db';
import { vi } from 'vitest';
import { Pool } from 'pg';

const signIn: Record<string, unknown> = vi.hoisted(() => ({}));

// NOTE: the running app has sign-in off and no key (.env); these tests serve their own with both
vi.mock('../../src/helpers/env', async (importOriginal) => {
  const { env: loaded }: { env: object } = await importOriginal();
  const env: object = Object.assign(signIn, loaded, { AUTH_DISABLED: false, LOG_LEVEL: 'silent' });

  return { env };
});

// NOTE: it looks for the package.json of the program that loaded it, which vitest has not
vi.mock('prometheus-api-metrics', () => ({
  koaMiddleware: (): Middleware => (_ctx: Context, next: Next) => next(),
}));

describe('AI plans', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const mine: string = 'v1/users/me/ai-credentials';
  const key: string = 'a1'.repeat(32);

  interface Answer {
    status: number;
    body: unknown;
  }

  function answerOf({ status, data }: AxiosResponse): Answer {
    const answer: Answer = { status, body: data };

    return answer;
  }

  function listOf(data: AiCredential[]): Answer {
    const answer: Answer = {
      status: HttpStatusCodes.OK,
      body: { metadata: { limit: 25, page: 1, total: data.length }, data },
    };

    return answer;
  }

  async function list(headers: Record<string, string>): Promise<Answer> {
    const response: AxiosResponse = await forge.client.get(mine, { headers });
    const answer: Answer = answerOf(response);

    return answer;
  }

  // NOTE: every page, as other tests add people too
  async function findPerson(headers: Record<string, string>, id: string): Promise<User> {
    const limit: number = 50;

    for (let page: number = 1; ; page++) {
      const { data }: AxiosResponse = await forge.client.get('v1/users', {
        params: { page, limit },
        headers,
      });

      const found: User | undefined = data.data.find((user: User) => user.id === id);

      if (found) return found;
      if (page * limit >= data.metadata.total) throw new Error(`No person ${id}`);
    }
  }

  beforeAll(async function () {
    const settings: Record<string, unknown> = await signInSettings(provider, forge);
    const pipeline: Pipeline = buildPipeline();

    Object.assign(signIn, settings);

    const app: Koa = await buildSignInApp(pool, pipeline);

    await forge.start(app);
  });

  beforeEach(function () {
    signIn.AI_CREDENTIALS_KEY = key;
    signIn.AUTH_DISABLED = false;
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  it('should show the plan of a person who saves a token, never the token', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('viewer');
    const saved: AxiosResponse<AiCredential> = await forge.saveAiPlan(headers);
    const { created }: AiCredential = saved.data;
    const plan: AiCredential = { user_id: user.id, provider: 'claude', created };
    const listed: Answer = await list(headers);

    expect(answerOf(saved)).toEqual({ status: HttpStatusCodes.OK, body: plan });
    expect(Date.now() - Date.parse(created)).toBeLessThan(60_000);
    expect(listed).toEqual(listOf([plan]));
  });

  it('should encrypt the same token differently each time', async function () {
    const token: string = buildAiToken();
    const { user, headers }: SignedIn = await forge.signInWith('member');

    await forge.saveAiPlan(headers, token);

    const first: string = await DB.getAiSecret(user.id);

    await forge.saveAiPlan(headers, token);

    const second: string = await DB.getAiSecret(user.id);
    const stored: string = [first, second]
      .map((secret) => Buffer.from(secret, 'base64').toString('latin1'))
      .join();

    expect(first).not.toBe(second);
    expect(stored).not.toContain(token);
    expect(`${first}${second}`).not.toContain(token);
  });

  it('should keep only the last token for a provider', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');

    await forge.saveAiPlan(headers);

    const { data: last }: AxiosResponse<AiCredential> = await forge.saveAiPlan(headers);
    const listed: Answer = await list(headers);

    expect(listed).toEqual(listOf([last]));
  });

  it("should not list someone else's plan", async function () {
    const other: SignedIn = await forge.signInWith('member');
    const { headers }: SignedIn = await forge.signInWith('admin');

    await forge.saveAiPlan(other.headers);

    const listed: Answer = await list(headers);

    expect(listed).toEqual(listOf([]));
  });

  it.each([
    { name: 'an API key', token: 'sk-ant-api03-abc' },
    { name: 'a token with a line break', token: 'sk-ant-oat01-abc\n' },
    { name: 'a token with a line break inside', token: 'sk-ant-oat01-a\nb' },
    { name: 'other text', token: 'hello' },
  ])('should refuse $name and save nothing', async function ({ token }) {
    const { headers }: SignedIn = await forge.signInWith('member');
    const refused: AxiosResponse = await forge.saveAiPlan(headers, token);
    const listed: Answer = await list(headers);

    expect(answerOf(refused)).toEqual({
      status: HttpStatusCodes.BAD_REQUEST,
      body: { description: 'This is not a claude token: use what `claude setup-token` prints' },
    });

    expect(listed).toEqual(listOf([]));
  });

  it('should refuse an unknown provider and save nothing', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const refused: AxiosResponse = await forge.client.put(
      `${mine}/openai`,
      { token: buildAiToken() },
      { headers },
    );

    const listed: Answer = await list(headers);

    expect(answerOf(refused)).toEqual({
      status: HttpStatusCodes.BAD_REQUEST,
      body: {
        description: '["path/provider should be equal to one of the allowed values [claude]"]',
      },
    });

    expect(listed).toEqual(listOf([]));
  });

  it('should remove a plan once', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');

    await forge.saveAiPlan(headers);

    const removed: AxiosResponse = await forge.client.delete(`${mine}/claude`, { headers });
    const again: AxiosResponse = await forge.client.delete(`${mine}/claude`, { headers });
    const listed: Answer = await list(headers);

    expect(answerOf(removed)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
    expect(answerOf(again)).toEqual({
      status: HttpStatusCodes.NOT_FOUND,
      body: { description: 'You have no claude plan' },
    });

    expect(listed).toEqual(listOf([]));
  });

  it('should not let a personal token read, save or remove a plan', async function () {
    const { headers }: SignedIn = await forge.signInWith('admin');
    const { token }: CreatedToken = await forge.createToken(headers, 'approve');
    const refused: Answer = {
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: 'Manage AI plans in the UI, not with a token' },
    };

    await forge.saveAiPlan(headers);

    const withToken: Record<string, string> = bearer(token);
    const read: Answer = await list(withToken);
    const saved: AxiosResponse = await forge.saveAiPlan(withToken);
    const removed: AxiosResponse = await forge.client.delete(`${mine}/claude`, {
      headers: withToken,
    });

    expect([read, answerOf(saved), answerOf(removed)]).toEqual([refused, refused, refused]);
  });

  it.each([
    { method: 'get', url: mine },
    { method: 'put', url: `${mine}/claude`, data: { token: 'sk-ant-oat01-abc' } },
    { method: 'delete', url: `${mine}/claude` },
    { method: 'delete', url: `v1/users/${randomUUID()}/ai-credentials/claude` },
  ])('should need a session for $method $url', async function ({ method, url, data }) {
    const response: AxiosResponse = await forge.client.request({
      method,
      url,
      data,
      headers: { 'x-request-id': randomUUID() },
    });

    expect(answerOf(response)).toEqual({
      status: HttpStatusCodes.UNAUTHORIZED,
      body: { description: 'Sign in first' },
    });
  });

  it('should only let people remove a plan while there is no key', async function () {
    const { headers }: SignedIn = await forge.signInWith('member');
    const off: Answer = {
      status: HttpStatusCodes.CONFLICT,
      body: { description: 'Forge takes no AI plans: AI_CREDENTIALS_KEY is not set' },
    };

    await forge.saveAiPlan(headers);
    signIn.AI_CREDENTIALS_KEY = undefined;

    const listed: Answer = await list(headers);
    const saved: AxiosResponse = await forge.saveAiPlan(headers);
    const removed: AxiosResponse = await forge.client.delete(`${mine}/claude`, { headers });

    expect([listed, answerOf(saved)]).toEqual([off, off]);
    expect(answerOf(removed)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
  });

  describe('When sign-in is off', function () {
    let headers: Record<string, string>;
    const plan: AiCredential = {
      user_id: LocalUser.ID,
      provider: 'claude',
      created: expect.any(String),
    };

    beforeEach(function () {
      headers = { 'x-request-id': randomUUID() };
      signIn.AUTH_DISABLED = true;
    });

    afterEach(async function () {
      await DB.deleteUser(LocalUser.ID);
    });

    it('should save, list and remove one plan without a session', async function () {
      const saved: AxiosResponse = await forge.saveAiPlan(headers);
      const listed: Answer = await list(headers);
      const removed: AxiosResponse = await forge.client.delete(`${mine}/claude`, { headers });
      const again: AxiosResponse = await forge.client.delete(`${mine}/claude`, { headers });
      const after: Answer = await list(headers);

      expect(answerOf(saved)).toEqual({ status: HttpStatusCodes.OK, body: plan });
      expect(listed).toEqual(listOf([saved.data]));
      expect(answerOf(removed)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
      expect(answerOf(again)).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: 'You have no claude plan' },
      });

      expect(after).toEqual(listOf([]));
    });

    it('should show the same plan whoever X-User-Id names', async function () {
      const { data: saved }: AxiosResponse<AiCredential> = await forge.saveAiPlan({
        ...headers,
        'x-user-id': `maya-${randomUUID()}`,
      });

      const listed: Answer = await list({ ...headers, 'x-user-id': `dan-${randomUUID()}` });

      expect(listed).toEqual(listOf([saved]));
    });

    it('should keep one plan when two are saved at once', async function () {
      const saved: AxiosResponse[] = await Promise.all([
        forge.saveAiPlan(headers),
        forge.saveAiPlan(headers),
      ]);

      const listed: Answer = await list(headers);

      expect(saved.map(answerOf)).toEqual([
        { status: HttpStatusCodes.OK, body: plan },
        { status: HttpStatusCodes.OK, body: plan },
      ]);

      expect(listed).toEqual(listOf([plan]));
    });

    it('should still take no plan without a key', async function () {
      const off: Answer = {
        status: HttpStatusCodes.CONFLICT,
        body: { description: 'Forge takes no AI plans: AI_CREDENTIALS_KEY is not set' },
      };

      signIn.AI_CREDENTIALS_KEY = undefined;

      const listed: Answer = await list(headers);
      const saved: AxiosResponse = await forge.saveAiPlan(headers);

      expect([listed, answerOf(saved)]).toEqual([off, off]);
    });

    it.each([{ change: 'disabled' }, { change: 'disabled, then restored' }])(
      'should take a plan again after an admin set the local user $change',
      async function ({ change }) {
        await forge.saveAiPlan(headers);
        await forge.updateUser(LocalUser.ID, { status: 'disabled' });

        if (change.includes('restored')) await forge.updateUser(LocalUser.ID, { status: 'active' });

        const between: Answer = await list(headers);
        const saved: AxiosResponse = await forge.saveAiPlan(headers);
        const listed: Answer = await list(headers);

        expect(between).toEqual(listOf([]));
        expect(answerOf(saved)).toEqual({ status: HttpStatusCodes.OK, body: plan });
        expect(listed).toEqual(listOf([plan]));
      },
    );
  });

  it.each([{ name: 'with a key', used: key }, { name: 'without a key' }])(
    'should let an admin see who has a plan and remove it, $name',
    async function ({ used }) {
      const { user, headers }: SignedIn = await forge.signInWith('member');
      const { headers: admin }: SignedIn = await forge.signInWith('admin');
      const { data: plan }: AxiosResponse<AiCredential> = await forge.saveAiPlan(headers);
      const url: string = `v1/users/${user.id}/ai-credentials/claude`;

      signIn.AI_CREDENTIALS_KEY = used;

      const before: User = await findPerson(admin, user.id);
      const removed: AxiosResponse = await forge.client.delete(url, { headers: admin });
      const again: AxiosResponse = await forge.client.delete(url, { headers: admin });
      const after: User = await findPerson(admin, user.id);

      expect(before.ai_credentials).toEqual([plan]);
      expect(answerOf(removed)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
      expect(answerOf(again)).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Person '${user.id}' has no claude plan` },
      });

      expect(after).not.toHaveProperty('ai_credentials');
    },
  );

  it('should not let an approver see who has a plan, or remove one', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('member');
    const { headers: approver }: SignedIn = await forge.signInWith('approver');
    const url: string = `v1/users/${user.id}/ai-credentials/claude`;
    const refused: Answer = {
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: 'Your role, approver, cannot do this' },
    };

    const { data: plan }: AxiosResponse<AiCredential> = await forge.saveAiPlan(headers);
    const seen: User = await findPerson(approver, user.id);
    const removed: AxiosResponse = await forge.client.delete(url, { headers: approver });
    const kept: Answer = await list(headers);

    expect(seen).not.toHaveProperty('ai_credentials');
    expect(answerOf(removed)).toEqual(refused);
    expect(kept).toEqual(listOf([plan]));
  });

  it('should delete the plan of a person it removes, also once they are back', async function () {
    const { person, user, headers }: SignedIn = await forge.signInWith('member');
    const { headers: admin }: SignedIn = await forge.signInWith('admin');

    await forge.saveAiPlan(headers);
    await forge.updateUser(user.id, { status: 'disabled' });

    const removed: User = await findPerson(admin, user.id);

    await forge.updateUser(user.id, { status: 'active' });

    const back: AxiosResponse = await forge.signIn(person);
    const newHeaders: Record<string, string> = forge.headersOf(back);
    const listed: Answer = await list(newHeaders);

    expect(removed).not.toHaveProperty('ai_credentials');
    expect(listed).toEqual(listOf([]));
  });

  it('should keep the plan and the session of a person set to the status they have', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('member');
    const { data: plan }: AxiosResponse<AiCredential> = await forge.saveAiPlan(headers);

    await forge.updateUser(user.id, { status: 'active' });

    const listed: Answer = await list(headers);

    expect(listed).toEqual(listOf([plan]));
  });

  it('should not save a plan for a person whose removal commits meanwhile', async function () {
    const { user, headers }: SignedIn = await forge.signInWith('member');
    const commit: () => Promise<void> = await DB.startRemoval(user.id);
    const saving: Promise<AxiosResponse> = forge.saveAiPlan(headers);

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
