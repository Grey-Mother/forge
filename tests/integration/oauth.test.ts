import { CreateTicketInput, Ticket } from '../../src/servers/tickets/tickets.types';
import { CreatedToken, Token } from '../../src/servers/tokens/tokens.types';
import { OauthRow } from '../../src/integrations/postgres/postgres.types';
import { AppTokens, OauthApp, Answered, Question } from '../utils/oauth';
import { buildSignInApp, signInSettings } from '../utils/sign-in-app';
import { buildPipeline, buildTicketInput } from '../utils/builders';
import { SignInForge, SignedIn, bearer } from '../utils/sign-in';
import { Role } from '../../src/servers/users/users.types';
import Koa, { Middleware, Context, Next } from 'koa';
import { isString } from '../../src/helpers/utils';
import { logger } from '../../src/helpers/logger';
import HttpStatusCodes from 'http-status-codes';
import { createServer, Server } from 'http';
import { MockInstance, vi } from 'vitest';
import { OidcFake } from '../utils/oidc';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import DB from '../utils/db';
import { Pool } from 'pg';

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

describe('Signing in to /mcp from an AI client', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const hour: number = 3_600_000;
  const day: number = 24 * hour;

  interface Answer {
    status: number;
    body: unknown;
  }

  interface ToolAnswer {
    isError: boolean;
    text: string;
  }

  const notWithToken: Answer = {
    status: HttpStatusCodes.FORBIDDEN,
    body: { description: 'Allow apps in the UI, not with a token' },
  };

  const signInFirst: Answer = {
    status: HttpStatusCodes.UNAUTHORIZED,
    body: { description: 'Sign in first' },
  };

  const invalidGrant: Answer = {
    status: HttpStatusCodes.BAD_REQUEST,
    body: { error: 'invalid_grant', error_description: 'grant request is invalid' },
  };

  const unknownApp: Answer = {
    status: HttpStatusCodes.BAD_REQUEST,
    body: {
      error: 'invalid_client',
      error_description: 'client_id metadata document fetch not allowed',
    },
  };

  const signInOver: Answer = {
    status: HttpStatusCodes.NOT_FOUND,
    body: { description: 'This sign-in is over: start again in your AI client' },
  };

  let claude: OauthApp;

  function answerOf({ status, data }: AxiosResponse): Answer {
    const answer: Answer = { status, body: data };

    return answer;
  }

  async function callMcp(headers: object, name: string, args: object = {}): Promise<AxiosResponse> {
    const response: AxiosResponse = await forge.client.post(
      'mcp',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
      { headers: { accept: 'application/json, text/event-stream', ...headers } },
    );

    return response;
  }

  async function callTool(token: string, name: string, args?: object): Promise<ToolAnswer> {
    const { data }: AxiosResponse = await callMcp(bearer(token), name, args);
    const { result }: any = isString(data)
      ? JSON.parse(data.split('data: ')[1].split('\n')[0])
      : data;

    const answer: ToolAnswer = { isError: Boolean(result.isError), text: result.content[0].text };

    return answer;
  }

  async function statusOf(token: string): Promise<number> {
    const { status }: AxiosResponse = await callMcp(bearer(token), 'list_organizations');

    return status;
  }

  async function listTokens(headers: Record<string, string>): Promise<Token[]> {
    const { data }: AxiosResponse = await forge.client.get('v1/users/me/tokens', { headers });
    const { data: tokens }: { data: Token[] } = data;

    return tokens;
  }

  beforeAll(async function () {
    const settings: object = await signInSettings(provider, forge);

    Object.assign(signIn, settings);

    const app: Koa = await buildSignInApp(pool, buildPipeline());

    await forge.start(app);
  });

  beforeEach(function () {
    claude = new OauthApp(forge);
    claude.publish();
  });

  afterEach(function () {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(async function () {
    await DB.deleteOpenSignIns();
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  describe('When a client asks how to sign in', function () {
    const metadataUrl: string = `${forge.publicUrl}/.well-known/oauth-protected-resource/mcp`;

    it.each([
      { name: 'without a token', headers: {}, error: '' },
      {
        name: 'with a token forge does not know',
        headers: { authorization: 'Bearer old' },
        error: 'error="invalid_token", ',
      },
    ])('should say where on /mcp $name', async function ({ headers, error }) {
      const response: AxiosResponse = await callMcp(headers, 'show_board');

      expect(answerOf(response)).toEqual(signInFirst);
      expect(response.headers['www-authenticate']).toBe(
        `Bearer ${error}scope="read write approve", resource_metadata="${metadataUrl}"`,
      );
    });

    it('should send a person whose personal token ended to Settings, not to the sign-in', async function () {
      const response: AxiosResponse = await callMcp(
        { authorization: 'Bearer forge_old' },
        'show_board',
      );

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.UNAUTHORIZED,
        body: { description: 'This token expired or was revoked: create a new one in Settings' },
      });

      expect(response.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
    });

    it('should not say so on the rest of the API', async function () {
      const response: AxiosResponse = await forge.getMe({ 'x-request-id': randomUUID() });

      expect(answerOf(response)).toEqual(signInFirst);
      expect(response.headers).not.toHaveProperty('www-authenticate');
    });

    it('should describe /mcp', async function () {
      const response: AxiosResponse = await forge.client.get(new URL(metadataUrl).pathname);

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          resource: `${forge.publicUrl}/mcp`,
          resource_name: 'forge',
          authorization_servers: [forge.publicUrl],
          scopes_supported: ['read', 'write', 'approve'],
          bearer_methods_supported: ['header'],
        },
      });
    });

    it('should give public addresses only, whatever host a request names', async function () {
      const { data }: AxiosResponse = await forge.client.get(
        '.well-known/oauth-authorization-server',
        { headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' } },
      );

      const urls: string[] = Object.keys(data).filter((key) => /_(endpoint|uri)$/.test(key));

      // NOTE: forge-ui's proxy passes only these, so another one the library adds must not go unseen
      expect(Object.fromEntries(urls.map((key) => [key, data[key]]))).toEqual({
        authorization_endpoint: `${forge.publicUrl}/oauth/authorize`,
        token_endpoint: `${forge.publicUrl}/oauth/token`,
        revocation_endpoint: `${forge.publicUrl}/oauth/revoke`,
        jwks_uri: `${forge.publicUrl}/oauth/jwks`,
      });

      expect(data).toMatchObject({
        issuer: forge.publicUrl,
        code_challenge_methods_supported: ['S256'],
        client_id_metadata_document_supported: true,
      });

      expect(data).not.toHaveProperty('dpop_signing_alg_values_supported');
    });
  });

  describe('When a person is asked', function () {
    const fromElsewhere: Answer = {
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: `Changes are only taken from ${forge.publicUrl}` },
    };

    it('should have a signed-out person sign in first, and read no client document', async function () {
      const { path }: { path: string } = claude.toAuthorize();
      const { headers }: AxiosResponse = await forge.client.get(path);
      const search: string = path.slice(path.indexOf('?'));

      expect(headers.location).toBe(`${forge.publicUrl}/connect${search}`);
      expect(claude.fetched).toEqual([]);
    });

    it('should keep the sign-in in a cookie the consent API gets too', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const response: AxiosResponse = await claude.visit(headers);
      const cookie: string | undefined = response.headers['set-cookie']?.find((set) =>
        set.startsWith('__Host-_interaction='),
      );

      expect(cookie).toMatch(/; path=\/; expires=[^;]+; samesite=lax; secure; httponly$/i);
    });

    it.each<{ role: Role; scope: string; access: string[] }>([
      { role: 'viewer', scope: 'read write approve', access: ['read'] },
      { role: 'viewer', scope: 'write', access: ['read'] },
      { role: 'member', scope: 'read write approve', access: ['read', 'write'] },
      { role: 'approver', scope: 'read write approve', access: ['read', 'write', 'approve'] },
      { role: 'approver', scope: 'approve', access: ['read', 'write', 'approve'] },
      { role: 'approver', scope: 'write', access: ['read', 'write'] },
    ])('should offer a $role $access of $scope', async function ({ role, scope, access }) {
      const { headers }: SignedIn = await forge.signInWith(role);
      const question: Question = await claude.open(headers, { scope });
      const response: AxiosResponse = await claude.ask(question);

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          client: {
            name: 'Claude Code',
            host: 'claude.ai',
            known: true,
            redirect_host: 'localhost',
          },
          access,
        },
      });
    });

    it.each([
      { name: 'nothing forge has', scope: 'profile' },
      { name: 'an identity too', scope: 'openid read' },
    ])('should connect a client that asks for $name', async function ({ scope }) {
      const { headers }: SignedIn = await forge.signInWith('admin');
      const question: Question = await claude.open(headers, { scope });
      const { data }: AxiosResponse = await claude.ask(question);
      const { code }: Answered = await claude.allow(question, 'read');
      const { data: tokens }: AxiosResponse = await claude.swap(code, question.verifier);
      const me: AxiosResponse = await forge.getMe(bearer(tokens.access_token));

      expect(data.access).toEqual(['read']);
      expect(me.data.role).toBe('viewer');
    });

    it.each([
      { name: 'that is not known', client_name: 'Claude Code', shown: 'Claude Code' },
      { name: 'whose name hides something', client_name: 'Claude\u202E', shown: 'evil.example' },
      { name: 'whose name is a text', client_name: 'Safe '.repeat(13), shown: 'evil.example' },
    ])('should warn about an app $name', async function ({ client_name, shown }) {
      const { headers }: SignedIn = await forge.signInWith('member');
      const unknown: OauthApp = new OauthApp(forge, `https://evil.example/${randomUUID()}`);

      unknown.publish({ client_name });

      const question: Question = await unknown.open(headers);
      const { data }: AxiosResponse = await unknown.ask(question);

      expect(data.client).toEqual({
        name: shown,
        host: 'evil.example',
        known: false,
        redirect_host: 'localhost',
      });
    });

    it('should not let an app name another site as where the answer goes', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const redirect_uri: string = 'evilapp://claude.ai/callback';

      claude.publish({ redirect_uris: [redirect_uri] });

      const question: Question = await claude.open(headers, { redirect_uri });
      const response: AxiosResponse = await claude.ask(question);

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          client: {
            name: 'Claude Code',
            host: 'claude.ai',
            known: true,
            redirect_host: 'evilapp:',
          },
          access: ['read', 'write'],
        },
      });
    });

    // NOTE: the library itself asks again only for native apps
    it('should ask again about a web app the person already connected', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');

      claude.publish({ application_type: 'web', redirect_uris: [claude.redirectUri] });

      const first: Question = await claude.open(headers);
      const { code }: Answered = await claude.allow(first);
      const again: Question = await claude.open(first.headers);
      const asked: AxiosResponse = await claude.ask(again);

      expect(code).not.toBe('');
      expect(asked.status).toBe(HttpStatusCodes.OK);
      expect(again.uid).not.toBe(first.uid);
    });

    it('should tell the client when the person refuses', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const question: Question = await claude.open(headers);
      const answer: AxiosResponse = await claude.answer(question, { decision: 'refuse' });

      expect(await claude.finish(question, answer)).toEqual({ code: '', error: 'access_denied' });
      expect(await listTokens(headers)).toEqual([]);
    });

    it.each([
      { name: 'more than the role may', body: { decision: 'allow', access: 'approve' } },
      { name: 'no access', body: { decision: 'allow' } },
    ])('should answer 400 to a member who allows $name', async function ({ body }) {
      const { headers }: SignedIn = await forge.signInWith('member');
      const question: Question = await claude.open(headers);
      const response: AxiosResponse = await claude.answer(question, body);

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: 'Choose one of the offered: read, write' },
      });
    });

    it('should not let a token, or another site, allow an app', async function () {
      const { headers }: SignedIn = await forge.signInWith('admin');
      const { token }: CreatedToken = await forge.createToken(headers, 'approve');
      const question: Question = await claude.open(headers);
      const body: object = { decision: 'allow', access: 'approve' };
      const withToken: Question = {
        ...question,
        headers: { ...question.headers, ...bearer(token) },
      };

      const elsewhere: Question = {
        ...question,
        headers: { ...question.headers, origin: 'https://evil.example' },
      };

      const answers: AxiosResponse[] = [
        await claude.ask(withToken),
        await claude.answer(withToken, body),
        await claude.answer(elsewhere, body),
      ];

      expect(answers.map(answerOf)).toEqual([notWithToken, notWithToken, fromElsewhere]);
    });

    it("should answer 404 without the sign-in's own cookie", async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const question: Question = await claude.open(headers);
      const other: SignedIn = await forge.signInWith('member');
      const response: AxiosResponse = await claude.ask({ ...question, headers: other.headers });

      expect(answerOf(response)).toEqual(signInOver);
    });
  });

  describe('When a client asks for something else than it may', function () {
    it('should answer only the sign-in this browser has open', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const first: Question = await claude.open(headers);
      const second: Question = await claude.open(first.headers);
      const mixed: Question = { ...second, uid: first.uid };
      const asked: AxiosResponse = await claude.ask(mixed);
      const body: object = { decision: 'allow', access: 'write' };
      const answered: AxiosResponse = await claude.answer(mixed, body);

      expect([asked, answered].map(answerOf)).toEqual([signInOver, signInOver]);
    });

    // NOTE: a page on another subdomain can plant the cookies of its own sign-in in a person's browser
    it('should give the connection of a person to nobody else', async function () {
      const thief: SignedIn = await forge.signInWith('viewer');
      const victim: SignedIn = await forge.signInWith('approver');
      const question: Question = await claude.open(thief.headers);
      const planted: string = question.headers.cookie.replace(thief.headers.cookie, '');
      const headers: Record<string, string> = {
        ...victim.headers,
        cookie: `${victim.headers.cookie}${planted}`,
      };

      const answer: AxiosResponse = await claude.answer(
        { ...question, headers },
        { decision: 'allow', access: 'approve' },
      );

      // NOTE: the library goes by the cookie alone, so the thief may try any address
      const elsewhere: string = `${forge.publicUrl}/oauth/authorize/other`;
      const guessed: Answered = await claude.finish(question, {
        ...answer,
        data: { url: elsewhere },
      });

      const taken: Answered = await claude.finish(question, answer);

      expect(answer.status).toBe(HttpStatusCodes.OK);
      expect([guessed, taken]).toEqual([{ code: '' }, { code: '' }]);
    });

    it('should send nobody on with the refusal of another person', async function () {
      const thief: SignedIn = await forge.signInWith('viewer');
      const victim: SignedIn = await forge.signInWith('member');
      const question: Question = await claude.open(thief.headers);
      const answer: AxiosResponse = await claude.answer(question, { decision: 'refuse' });
      const planted: string = question.headers.cookie.replace(thief.headers.cookie, '');
      const headers: Record<string, string> = {
        ...victim.headers,
        cookie: `${victim.headers.cookie}${planted}`,
      };

      const { pathname }: URL = new URL(answer.data.url);
      const response: AxiosResponse = await forge.client.get(pathname, { headers });

      expect(response.headers.location).toBe(`${forge.publicUrl}/connect/failed`);
    });

    it('should read no document and send nobody away for a signed-out caller', async function () {
      const { path }: { path: string } = claude.toAuthorize();
      const resumed: string = path.replace('authorize?', 'authorize/any?');
      const { headers }: AxiosResponse = await forge.client.get(resumed);

      expect(headers.location).toBe(`${forge.publicUrl}/connect/failed`);
      expect(claude.fetched).toEqual([]);
    });

    it("should say so when the client's website is down", async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const question: Question = await claude.open(headers);

      claude.withdraw();
      // NOTE: past the time the library keeps the document
      vi.setSystemTime(Date.now() + 60_000);

      const response: AxiosResponse = await claude.ask(question);

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: 'The website of this app does not answer: try again in a minute' },
      });
    });

    it.each<{ name: string; change: Record<string, string> }>([
      { name: 'another redirect address', change: { redirect_uri: 'https://evil.example/cb' } },
      { name: 'a client that has no document', change: { client_id: 'nobody' } },
    ])('should stop at a page of forge for $name', async function ({ change }) {
      const { headers }: SignedIn = await forge.signInWith('member');
      const response: AxiosResponse = await claude.visit(headers, change);

      expect(response.headers.location).toBe(`${forge.publicUrl}/connect/failed`);
    });

    it.each<{ name: string; change: Record<string, string>; error: string }>([
      {
        name: 'another resource',
        change: { resource: 'https://evil.example/mcp' },
        error: 'invalid_target',
      },
      {
        name: 'no PKCE',
        change: { code_challenge: '', code_challenge_method: '' },
        error: 'invalid_request',
      },
    ])('should refuse $name', async function ({ change, error }) {
      const { headers }: SignedIn = await forge.signInWith('member');
      const response: AxiosResponse = await claude.visit(headers, change);
      const { origin, searchParams }: URL = new URL(response.headers.location);

      expect(origin).toBe('http://localhost:53123');
      expect(searchParams.get('error')).toBe(error);
    });

    it.each<{ name: string; change: Record<string, string> }>([
      { name: 'asks for no page', change: { prompt: 'none' } },
      {
        name: 'asks for its answer in a form',
        change: { prompt: 'none', response_mode: 'form_post' },
      },
      { name: 'has no PKCE', change: { code_challenge: '', code_challenge_method: '' } },
    ])('should send nobody to an unknown site that $name', async function ({ change }) {
      const { headers }: SignedIn = await forge.signInWith('member');
      const unknown: OauthApp = new OauthApp(forge, `https://evil.example/${randomUUID()}`);

      unknown.publish();

      const response: AxiosResponse = await unknown.visit(headers, change);

      expect(response.headers.location).toBe(`${forge.publicUrl}/connect/failed`);
    });

    // NOTE: anyone can ask for a token as such an app, once one person opened its link
    it('should read little of what an app has forge read next to its document', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const chunk: Uint8Array = new Uint8Array(16_384);
      const keysUrl: string = 'https://claude.ai/keys.json';
      const read: string[] = [];
      let sent: number = 0;

      claude.publish({
        token_endpoint_auth_method: 'private_key_jwt',
        jwks_uri: keysUrl,
        sector_identifier_uri: 'https://claude.ai/sector.json',
      });

      const { fetch }: typeof globalThis = globalThis;

      vi.stubGlobal('fetch', async (url: string, init?: RequestInit): Promise<Response> => {
        const address: string = String(url);

        if (address === claude.clientId) {
          const document: Response = await fetch(url, init);

          return document;
        }

        read.push(address);

        const body: ReadableStream = new ReadableStream({
          pull: (controller): void => {
            sent += chunk.length;

            // NOTE: ends on its own, so a forge without a limit fails this test and not the computer
            if (sent > 10_000_000) controller.close();
            else controller.enqueue(chunk);
          },
        });

        const response: Response = new Response(body);

        return response;
      });

      await claude.open(headers);

      const seconds: number = Math.floor(Date.now() / 1_000);
      const claims: object = {
        iss: claude.clientId,
        sub: claude.clientId,
        aud: forge.publicUrl,
        exp: seconds + 60,
        iat: seconds,
        jti: randomUUID(),
      };

      const assertion: string = [{ alg: 'RS256', kid: 'any' }, claims, 'junk']
        .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
        .join('.');

      const response: AxiosResponse = await claude.post('oauth/token', {
        grant_type: 'refresh_token',
        refresh_token: 'made-up',
        client_assertion: assertion,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
      });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.UNAUTHORIZED,
        body: { error: 'invalid_client', error_description: 'client authentication failed' },
      });

      expect(read).toEqual([keysUrl]);
      expect(sent).toBeLessThan(200_000);
    });

    // NOTE: the address is https, as a client's must be, and goes out as http, so only the library's guard can stop it
    it('should not call an address inside our network', async function () {
      vi.unstubAllGlobals();

      const calls: string[] = [];
      const inside: Server = createServer((req, res) => {
        calls.push(String(req.url));
        res.end('{}');
      });

      await new Promise<void>((resolve) => inside.listen(0, resolve));

      const { port } = inside.address() as AddressInfo;
      const { fetch }: typeof globalThis = globalThis;

      vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
        fetch(url.replace('https:', 'http:'), init),
      );

      const { headers }: SignedIn = await forge.signInWith('member');
      const response: AxiosResponse = await claude.visit(headers, {
        client_id: `https://localhost:${port}/client.json`,
      });

      await new Promise((resolve) => inside.close(resolve));

      expect(response.headers.location).toBe(`${forge.publicUrl}/connect/failed`);
      expect(calls).toEqual([]);
    });

    it('should read no document for an app that nobody connected', async function () {
      const response: AxiosResponse = await claude.renew('made-up');

      expect(answerOf(response)).toEqual(unknownApp);
      expect(claude.fetched).toEqual([]);
    });
  });

  describe('When an app is connected', function () {
    const noTokens: Answer = {
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: 'Manage tokens in the UI, not with a token' },
    };

    it.each<{ role: Role; access: string; acts: Role }>([
      { role: 'admin', access: 'read', acts: 'viewer' },
      { role: 'admin', access: 'write', acts: 'member' },
      { role: 'admin', access: 'approve', acts: 'approver' },
      { role: 'viewer', access: 'read', acts: 'viewer' },
    ])('should act as a $acts for a $role who allowed $access', async function (row) {
      const { user, headers }: SignedIn = await forge.signInWith(row.role);
      const { access_token }: AppTokens = await claude.connect(headers, row.access);
      const me: AxiosResponse = await forge.getMe(bearer(access_token));

      expect(await statusOf(access_token)).toBe(HttpStatusCodes.OK);
      expect(me.data).toMatchObject({ email: user.email, role: row.acts });
    });

    it('should decide a gate as its person, only with approve access and while they are an approver', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('approver');
      const { access_token: writes }: AppTokens = await claude.connect(headers);
      const { access_token: approves }: AppTokens = await claude.connect(headers, 'approve');
      const { title, description, dod }: CreateTicketInput = buildTicketInput();
      const created: ToolAnswer = await callTool(writes, 'create_ticket', {
        title,
        description,
        dod,
      });

      const { id, key }: Ticket = JSON.parse(created.text);

      forge.track({ tickets: [id] });

      const started: ToolAnswer = await callTool(writes, 'start_ticket', { ticket: key });
      const [run]: Ticket['runs'] = JSON.parse(started.text).runs;

      await forge.client.patch(
        `v1/tickets/${id}/runs/${run.id}`,
        { status: 'succeeded', result: { plan: '# Goal' } },
        { headers: { 'x-request-id': randomUUID() } },
      );

      const shown: ToolAnswer = await callTool(writes, 'get_ticket', { ticket: key });
      const { gate }: Ticket = JSON.parse(shown.text);
      const decision: object = {
        ticket: key,
        gate_id: gate?.id,
        gate: 'plan_approval',
        decision: 'approved',
      };

      const without: ToolAnswer = await callTool(writes, 'decide_gate', decision);

      await forge.updateUser(user.id, { role: 'member' });

      const demoted: ToolAnswer = await callTool(approves, 'decide_gate', decision);

      await forge.updateUser(user.id, { role: 'approver' });

      const decided: ToolAnswer = await callTool(approves, 'decide_gate', decision);
      const refusal: object = { isError: true, text: 'Your role, member, cannot do this' };

      expect([without, demoted]).toEqual([refusal, refusal]);
      expect(decided.text).toContain(`Approve plan · approved by ${user.email}`);
    });

    it('should not manage tokens or allow an app', async function () {
      const { headers }: SignedIn = await forge.signInWith('admin');
      const { access_token }: AppTokens = await claude.connect(headers, 'approve');
      const [{ id }]: Token[] = await listTokens(headers);
      const url: string = 'v1/users/me/tokens';
      const own: { headers: Record<string, string> } = { headers: bearer(access_token) };
      const question: Question = { uid: 'any', verifier: '', headers: bearer(access_token) };
      const answers: AxiosResponse[] = [
        await forge.client.post(url, { name: 'more' }, own),
        await forge.client.get(url, own),
        await forge.client.delete(`${url}/${id}`, own),
        await claude.ask(question),
        await claude.answer(question, { decision: 'allow', access: 'approve' }),
      ];

      expect(answers.map(answerOf)).toEqual([
        noTokens,
        noTokens,
        noTokens,
        notWithToken,
        notWithToken,
      ]);
    });

    it('should list it with the personal tokens, by who published it', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const { id }: CreatedToken = await forge.createToken(headers);
      const { access_token }: AppTokens = await claude.connect(headers);
      const [app, personal]: Token[] = await listTokens(headers);

      await statusOf(access_token);

      const [used]: Token[] = await listTokens(headers);

      expect(personal).not.toHaveProperty('host');
      expect(personal.id).toBe(id);
      expect(app).toEqual({
        id: expect.any(String),
        name: 'Claude Code',
        host: 'claude.ai',
        access: 'write',
        expires: expect.any(String),
        created: expect.any(String),
      });

      expect(Date.parse(app.expires) - Date.parse(app.created)).toBe(90 * day);
      expect(used.last_used).toEqual(expect.any(String));
    });

    it('should end at once when its person revokes it, and nobody else can', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const other: SignedIn = await forge.signInWith('admin');
      const { access_token, refresh_token }: AppTokens = await claude.connect(headers);
      const [{ id }]: Token[] = await listTokens(headers);
      const url: string = `v1/users/me/tokens/${id}`;
      const theirs: AxiosResponse = await forge.client.delete(url, { headers: other.headers });
      const still: number = await statusOf(access_token);
      const revoked: AxiosResponse = await forge.client.delete(url, { headers });
      const renewed: AxiosResponse = await claude.renew(refresh_token);

      expect(answerOf(theirs)).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Token '${id}' does not exist` },
      });

      expect([still, revoked.status]).toEqual([HttpStatusCodes.OK, HttpStatusCodes.NO_CONTENT]);

      expect(await statusOf(access_token)).toBe(HttpStatusCodes.UNAUTHORIZED);
      expect(answerOf(renewed)).toEqual(invalidGrant);
      expect(await listTokens(headers)).toEqual([]);
    });

    it('should end when its person is removed, also once they are back', async function () {
      const { person, user, headers }: SignedIn = await forge.signInWith('member');
      const { access_token, refresh_token }: AppTokens = await claude.connect(headers);

      await forge.updateUser(user.id, { status: 'disabled' });

      const removed: number = await statusOf(access_token);

      await forge.updateUser(user.id, { status: 'active' });
      await forge.signIn(person);

      const back: number = await statusOf(access_token);
      const renewed: AxiosResponse = await claude.renew(refresh_token);

      expect([removed, back]).toEqual([HttpStatusCodes.UNAUTHORIZED, HttpStatusCodes.UNAUTHORIZED]);
      expect(answerOf(renewed)).toEqual(invalidGrant);
    });

    it('should be the connection of who is signed in to forge now', async function () {
      const first: SignedIn = await forge.signInWith('member');
      const second: SignedIn = await forge.signInWith('member');
      const question: Question = await claude.open(first.headers);
      await claude.allow(question);

      const left: string = question.headers.cookie.replace(first.headers.cookie, '');
      const { access_token }: AppTokens = await claude.connect({
        ...second.headers,
        cookie: `${second.headers.cookie}${left}`,
      });

      expect(left).toContain('_session=');
      const me: AxiosResponse = await forge.getMe(bearer(access_token));

      expect(me.data.email).toBe(second.user.email);
    });
  });

  describe('When a client renews', function () {
    // NOTE: moves forge's clock, as nothing else makes a token an hour old
    function pass(ms: number): void {
      vi.setSystemTime(Date.now() + ms);
    }

    it('should end an access token after an hour, and renew it', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const { access_token, refresh_token }: AppTokens = await claude.connect(headers);

      pass(hour - 60_000);

      const before: number = await statusOf(access_token);

      pass(2 * 60_000);

      const after: number = await statusOf(access_token);
      const { data }: AxiosResponse<AppTokens> = await claude.renew(refresh_token);

      expect([before, after]).toEqual([HttpStatusCodes.OK, HttpStatusCodes.UNAUTHORIZED]);
      expect(await statusOf(data.access_token)).toBe(HttpStatusCodes.OK);
    });

    it('should take two renewals at once, and end the connection at a late second use', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const { refresh_token }: AppTokens = await claude.connect(headers);
      const both: AxiosResponse<AppTokens>[] = await Promise.all([
        claude.renew(refresh_token),
        claude.renew(refresh_token),
      ]);

      const working: number[] = await Promise.all(
        both.map(({ data }) => statusOf(data.access_token)),
      );

      pass(6_000);

      const again: AxiosResponse<AppTokens> = await claude.renew(refresh_token);

      // NOTE: 11 seconds after the first use, and 5 after the last: only the first one counts
      pass(5_000);

      const late: AxiosResponse = await claude.renew(refresh_token);
      const ended: number[] = await Promise.all(
        both.map(({ data }) => statusOf(data.access_token)),
      );

      expect(working).toEqual([HttpStatusCodes.OK, HttpStatusCodes.OK]);
      expect(again.status).toBe(HttpStatusCodes.OK);
      expect(answerOf(late)).toEqual(invalidGrant);
      expect(ended).toEqual([HttpStatusCodes.UNAUTHORIZED, HttpStatusCodes.UNAUTHORIZED]);
    });

    it("should keep the connection while the client's website is down", async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const { refresh_token }: AppTokens = await claude.connect(headers);

      claude.withdraw();
      pass(hour);

      const down: AxiosResponse = await claude.renew(refresh_token);

      claude.publish();

      const { data }: AxiosResponse<AppTokens> = await claude.renew(refresh_token);

      expect(answerOf(down)).toEqual({
        status: HttpStatusCodes.SERVICE_UNAVAILABLE,
        body: {
          error: 'temporarily_unavailable',
          error_description: 'client_id metadata document fetch failed',
        },
      });

      expect(await statusOf(data.access_token)).toBe(HttpStatusCodes.OK);
    });

    it('should end the connection when the client gives up a token', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const { access_token }: AppTokens = await claude.connect(headers);

      await claude.post('oauth/revoke', { token: access_token });

      expect(await statusOf(access_token)).toBe(HttpStatusCodes.UNAUTHORIZED);
      expect(await listTokens(headers)).toEqual([]);
    });

    it('should end a renewal token after 30 days, and a connection after 90', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const idle: AppTokens = await claude.connect(headers);
      const { refresh_token }: AppTokens = await claude.connect(headers);
      let latest: string = refresh_token;

      for (const _ of [29, 58, 87]) {
        pass(29 * day);

        const { data }: AxiosResponse<AppTokens> = await claude.renew(latest);

        latest = data.refresh_token;
      }

      const unused: AxiosResponse = await claude.renew(idle.refresh_token);

      pass(4 * day);

      // NOTE: nobody has the app connected any more, so forge does not even read its document
      const over: AxiosResponse = await claude.renew(latest);

      expect(latest).toEqual(expect.any(String));
      expect([unused, over].map(answerOf)).toEqual([invalidGrant, unknownApp]);
    });

    it('should end the connection when a code is used twice, and log whose it was', async function () {
      const log: MockInstance = vi.spyOn(logger, 'info');
      const { headers }: SignedIn = await forge.signInWith('member');
      const question: Question = await claude.open(headers);
      const { code }: Answered = await claude.allow(question);
      const { data }: AxiosResponse<AppTokens> = await claude.swap(code, question.verifier);
      const [{ id }]: Token[] = await listTokens(headers);
      const again: AxiosResponse = await claude.swap(code, question.verifier);

      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({ token_id: id, client_id: claude.clientId }),
        'Ended the connection of an app',
      );

      expect(answerOf(again)).toEqual(invalidGrant);
      expect(await statusOf(data.access_token)).toBe(HttpStatusCodes.UNAUTHORIZED);
    });
  });

  it('should leave no code or token in the log or the database', async function () {
    const lines: unknown[] = [];

    for (const level of ['info', 'warn', 'error'] as const)
      vi.spyOn(logger, level).mockImplementation((...line: unknown[]) => void lines.push(line));

    const { headers }: SignedIn = await forge.signInWith('member');
    const { access_token, refresh_token }: AppTokens = await claude.connect(headers);

    await claude.renew(refresh_token);
    await callTool(access_token, 'list_organizations');

    // NOTE: straight from the database, as no API shows what forge stores of a token
    const records: OauthRow[] = await DB.listOauthRecords();
    const stored: string = JSON.stringify(records);
    // NOTE: the one header a token may be in, which the logger redacts
    const logged: string = JSON.stringify(lines).replaceAll(/"authorization":"[^"]+"/g, '');

    expect(claude.secrets).toHaveLength(5);
    expect(lines.length).toBeGreaterThan(5);
    expect(claude.secrets.filter((secret) => stored.includes(secret))).toEqual([]);
    expect(claude.secrets.filter((secret) => logged.includes(secret))).toEqual([]);
  });
});
