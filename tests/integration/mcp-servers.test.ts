import { CreateMcpServerInput, McpServer } from '../../src/servers/mcp-servers/mcp-servers.types';
import { TokenAccess, CreatedToken } from '../../src/servers/tokens/tokens.types';
import { buildMcpToken, buildPipeline, ORGANIZATION } from '../utils/builders';
import { buildSignInApp, signInSettings } from '../utils/sign-in-app';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { SignInForge, SignedIn, bearer } from '../utils/sign-in';
import { Role } from '../../src/servers/users/users.types';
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

describe('MCP servers', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const pipeline: Pipeline = buildPipeline();
  const url: string = 'v1/mcp-servers';
  const key: string = 'a1'.repeat(32);
  const otherKey: string = 'b2'.repeat(32);
  const urlPattern: string =
    '["body/url should match pattern \\"^[Hh][Tt][Tt][Pp][Ss]://[^\\\\s\\\\x00-\\\\x1F\\\\x7F#\\\\\\\\]+$\\""]';

  const namePattern: string = '["body/name should match pattern \\"^[a-z0-9][a-z0-9_-]{0,39}$\\""]';

  const urlRefusal: string =
    'url must be an https address without a user, a password or a fragment';

  const tokenRefusal: string =
    'token must be 8 to 4096 visible ASCII characters, without spaces or line breaks';

  const off: Answer = {
    status: HttpStatusCodes.CONFLICT,
    body: { description: 'Forge has no MCP servers: AI_CREDENTIALS_KEY is not set' },
  };

  let admin: Record<string, string>;

  interface Answer {
    status: number;
    body: unknown;
  }

  function answerOf({ status, data }: AxiosResponse): Answer {
    const answer: Answer = { status, body: data };

    return answer;
  }

  function listOf(data: McpServer[]): Answer {
    const answer: Answer = {
      status: HttpStatusCodes.OK,
      body: { metadata: { total: data.length }, data },
    };

    return answer;
  }

  function refusalOf(description: string): Answer {
    const answer: Answer = { status: HttpStatusCodes.BAD_REQUEST, body: { description } };

    return answer;
  }

  // NOTE: what forge answers for a server of addMcpServer
  function serverOf(fields: Partial<McpServer> = {}): McpServer {
    const server: McpServer = {
      id: expect.any(String),
      name: 'acme-docs',
      url: 'https://mcp.acme.example/mcp',
      auth_type: 'bearer',
      enabled: true,
      all_organizations: false,
      organizations: [ORGANIZATION],
      stations: ['plan', 'build', 'review'],
      token_set: true,
      token_readable: true,
      token_saved: expect.any(String),
      created: expect.any(String),
      modified: expect.any(String),
      ...fields,
    };

    return server;
  }

  function isPatch(method: string): boolean {
    const patch: boolean = method === 'patch';

    return patch;
  }

  async function list(headers: Record<string, string> = admin): Promise<Answer> {
    const response: AxiosResponse = await forge.client.get(url, { headers });
    const answer: Answer = answerOf(response);

    return answer;
  }

  // NOTE: the four routes, each with a request that a person who may do it would get through
  async function askAll(headers: Record<string, string>, id: string): Promise<Answer[]> {
    const responses: AxiosResponse[] = [
      await forge.client.get(url, { headers }),
      await forge.createMcpServer({ name: 'other' }, headers),
      await forge.client.patch(`${url}/${id}`, { enabled: false }, { headers }),
      await forge.client.delete(`${url}/${id}`, { headers }),
    ];

    const answers: Answer[] = responses.map(answerOf);

    return answers;
  }

  // NOTE: times are in ms, so two saves in one ms would show the same time
  async function nextMs(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  beforeAll(async function () {
    const settings: Record<string, unknown> = await signInSettings(provider, forge);

    Object.assign(signIn, settings, { AI_CREDENTIALS_KEY: key });

    const app: Koa = await buildSignInApp(pool, pipeline);

    await forge.start(app);

    ({ headers: admin } = await forge.signInWith('admin'));
  });

  beforeEach(function () {
    signIn.AI_CREDENTIALS_KEY = key;
    signIn.AUTH_DISABLED = false;
  });

  afterEach(async function () {
    signIn.AI_CREDENTIALS_KEY = key;
    signIn.AUTH_DISABLED = false;
    await forge.deleteMcpServers();
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  describe('When an admin manages them', function () {
    it('should add one, with its defaults, and list it', async function () {
      const created: AxiosResponse<McpServer> = await forge.createMcpServer({
        organizations: undefined,
      });

      const listed: Answer = await list();
      const { token_saved, created: time, modified }: McpServer = created.data;

      expect(answerOf(created)).toEqual({
        status: HttpStatusCodes.CREATED,
        body: serverOf({ organizations: [] }),
      });

      expect([token_saved, modified]).toEqual([time, time]);
      expect(Date.now() - Date.parse(time)).toBeLessThan(60_000);
      expect(listed).toEqual(listOf([created.data]));
    });

    it('should list them by name', async function () {
      const search: McpServer = await forge.addMcpServer({ name: 'search' });
      const docs: McpServer = await forge.addMcpServer({ name: 'docs' });
      const listed: Answer = await list();

      expect(listed).toEqual(listOf([docs, search]));
    });

    it('should save every field sent, and the organizations in lower case and once each', async function () {
      const server: McpServer = await forge.addMcpServer({
        auth_type: 'header',
        auth_header: 'X-Api-Key',
        enabled: false,
        all_organizations: true,
        organizations: ['Grey-Mother', 'grey-mother', 'ACME'],
        stations: ['build'],
      });

      expect(server).toEqual(
        serverOf({
          auth_type: 'header',
          auth_header: 'X-Api-Key',
          enabled: false,
          all_organizations: true,
          organizations: ['grey-mother', 'acme'],
          stations: ['build'],
        }),
      );
    });

    it('should change only the fields sent', async function () {
      const server: McpServer = await forge.addMcpServer();

      await nextMs();

      const change: Partial<McpServer> = { enabled: false, stations: ['review'] };
      const changed: AxiosResponse<McpServer> = await forge.updateMcpServer(server.id, change);
      const listed: Answer = await list();
      const expected: McpServer = { ...server, ...change, modified: changed.data.modified };

      expect(answerOf(changed)).toEqual({ status: HttpStatusCodes.OK, body: expected });
      expect(Date.parse(changed.data.modified)).toBeGreaterThan(Date.parse(server.modified));
      expect(listed).toEqual(listOf([expected]));
    });

    it('should save the organizations of an edit in lower case', async function () {
      const { id }: McpServer = await forge.addMcpServer();
      const changed: AxiosResponse = await forge.updateMcpServer(id, {
        organizations: ['ACME', 'acme'],
      });

      expect(answerOf(changed)).toEqual({
        status: HttpStatusCodes.OK,
        body: serverOf({ organizations: ['acme'] }),
      });
    });

    it('should remove one once', async function () {
      const { id }: McpServer = await forge.addMcpServer();
      const removed: AxiosResponse = await forge.client.delete(`${url}/${id}`, { headers: admin });
      const again: AxiosResponse = await forge.client.delete(`${url}/${id}`, { headers: admin });
      const listed: Answer = await list();

      expect([answerOf(removed), answerOf(again)]).toEqual([
        { status: HttpStatusCodes.NO_CONTENT, body: '' },
        {
          status: HttpStatusCodes.NOT_FOUND,
          body: { description: `MCP server '${id}' does not exist` },
        },
      ]);

      expect(listed).toEqual(listOf([]));
    });

    it('should not find an unknown one to change', async function () {
      const id: string = randomUUID();
      const changed: AxiosResponse = await forge.updateMcpServer(id, { enabled: false });

      expect(answerOf(changed)).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `MCP server '${id}' does not exist` },
      });
    });

    it('should list the same servers after a restart', async function () {
      const server: McpServer = await forge.addMcpServer();
      const app: Koa = await buildSignInApp(pool, pipeline);

      await forge.restart(app);

      const listed: Answer = await list();

      expect(listed).toEqual(listOf([server]));
    });

    it('should work with AUTH_DISABLED, where every request is an admin', async function () {
      signIn.AUTH_DISABLED = true;

      const server: McpServer = await forge.addMcpServer();
      const listed: Answer = await list({ 'x-request-id': randomUUID() });

      expect(listed).toEqual(listOf([server]));
    });
  });

  describe('When someone else asks', function () {
    let id: string;

    beforeEach(async function () {
      ({ id } = await forge.addMcpServer());
    });

    it.each<{ role: Role }>([{ role: 'viewer' }, { role: 'member' }, { role: 'approver' }])(
      'should refuse a $role on every route',
      async function ({ role }) {
        const { headers }: SignedIn = await forge.signInWith(role);
        const answers: Answer[] = await askAll(headers, id);
        const refused: Answer = {
          status: HttpStatusCodes.FORBIDDEN,
          body: { description: `Your role, ${role}, cannot do this` },
        };

        expect(answers).toEqual([refused, refused, refused, refused]);
      },
    );

    it.each<{ access: TokenAccess; role: Role }>([
      { access: 'read', role: 'viewer' },
      { access: 'write', role: 'member' },
      { access: 'approve', role: 'approver' },
    ])(
      "should refuse an admin's personal token of access $access on every route",
      async function ({ access, role }) {
        const { token }: CreatedToken = await forge.createToken(admin, access);
        const headers: Record<string, string> = bearer(token);
        const answers: Answer[] = await askAll(headers, id);
        const refused: Answer = {
          status: HttpStatusCodes.FORBIDDEN,
          body: { description: `Your role, ${role}, cannot do this` },
        };

        expect(answers).toEqual([refused, refused, refused, refused]);
      },
    );

    it('should need a session on every route', async function () {
      const answers: Answer[] = await askAll({ 'x-request-id': randomUUID() }, id);
      const signedOut: Answer = {
        status: HttpStatusCodes.UNAUTHORIZED,
        body: { description: 'Sign in first' },
      };

      expect(answers).toEqual([signedOut, signedOut, signedOut, signedOut]);
    });
  });

  describe('When it stores a token', function () {
    it('should answer neither the token nor the stored secret, and store only the secret', async function () {
      const token: string = buildMcpToken();
      const created: AxiosResponse<McpServer> = await forge.createMcpServer({ token });
      const { id }: McpServer = created.data;
      const changed: AxiosResponse = await forge.updateMcpServer(id, { token });
      const secret: string = await DB.getMcpSecret(id);
      const listed: Answer = await list();
      const answers: string = JSON.stringify([created.data, changed.data, listed]);
      const stored: string = Buffer.from(secret, 'base64').toString('latin1');

      expect(answers).toContain(id);
      expect(answers).not.toContain(token);
      expect(answers).not.toContain(secret);
      expect(`${secret}${stored}`).not.toContain(token);
    });

    it('should keep the token of an edit without one, a rename too', async function () {
      const server: McpServer = await forge.addMcpServer();
      const before: string = await DB.getMcpSecret(server.id);

      await nextMs();

      const renamed: AxiosResponse = await forge.updateMcpServer(server.id, {
        name: 'renamed',
      });

      const after: string = await DB.getMcpSecret(server.id);

      expect(after).toBe(before);
      expect(answerOf(renamed)).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...server, name: 'renamed', modified: expect.any(String) },
      });
    });

    it('should replace the token of an edit with one', async function () {
      const server: McpServer = await forge.addMcpServer();
      const before: string = await DB.getMcpSecret(server.id);

      await nextMs();

      const changed: AxiosResponse<McpServer> = await forge.updateMcpServer(server.id, {
        token: buildMcpToken(),
      });

      const after: string = await DB.getMcpSecret(server.id);

      expect(after).not.toBe(before);
      expect(answerOf(changed)).toEqual({ status: HttpStatusCodes.OK, body: serverOf() });
      expect(Date.parse(changed.data.token_saved)).toBeGreaterThan(Date.parse(server.token_saved));
    });

    it('should say that it cannot read a token copied from another server', async function () {
      const { id }: McpServer = await forge.addMcpServer();
      const other: McpServer = await forge.addMcpServer({ name: 'other' });
      const secret: string = await DB.getMcpSecret(id);

      await DB.putMcpSecret(other.id, secret);

      const changed: AxiosResponse = await forge.updateMcpServer(other.id, {
        enabled: true,
      });

      expect(answerOf(changed)).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...other, token_readable: false, modified: expect.any(String) },
      });
    });

    it('should say that another key cannot read it, until the token is saved again', async function () {
      const server: McpServer = await forge.addMcpServer();

      signIn.AI_CREDENTIALS_KEY = otherKey;

      const listed: Answer = await list();
      const saved: AxiosResponse<McpServer> = await forge.updateMcpServer(server.id, {
        token: buildMcpToken(),
      });

      expect(listed).toEqual(listOf([{ ...server, token_readable: false }]));
      expect(answerOf(saved)).toEqual({ status: HttpStatusCodes.OK, body: serverOf() });
    });

    it('should answer 409 on every route without a key, and keep the servers', async function () {
      const server: McpServer = await forge.addMcpServer();

      signIn.AI_CREDENTIALS_KEY = undefined;

      const answers: Answer[] = await askAll(admin, server.id);

      signIn.AI_CREDENTIALS_KEY = key;

      const listed: Answer = await list();

      expect(answers).toEqual([off, off, off, off]);
      expect(listed).toEqual(listOf([server]));
    });
  });

  describe('When a name is taken', function () {
    const taken: Answer = {
      status: HttpStatusCodes.CONFLICT,
      body: { description: "An MCP server named 'acme-docs' already exists" },
    };

    it('should refuse to add or rename one to it', async function () {
      const server: McpServer = await forge.addMcpServer();
      const other: McpServer = await forge.addMcpServer({ name: 'other' });
      const added: AxiosResponse = await forge.createMcpServer();
      const renamed: AxiosResponse = await forge.updateMcpServer(other.id, { name: server.name });
      const listed: Answer = await list();

      expect([answerOf(added), answerOf(renamed)]).toEqual([taken, taken]);
      expect(listed).toEqual(listOf([server, other]));
    });

    it('should add one of two sent at the same time', async function () {
      const responses: AxiosResponse[] = await Promise.all([
        forge.createMcpServer(),
        forge.createMcpServer(),
      ]);

      const answers: Answer[] = responses.map(answerOf).toSorted((a, b) => a.status - b.status);

      expect(answers).toEqual([{ status: HttpStatusCodes.CREATED, body: serverOf() }, taken]);
    });
  });

  describe('When its header changes', function () {
    it('should clear the header of one that changes to bearer', async function () {
      const server: McpServer = await forge.addMcpServer({
        auth_type: 'header',
        auth_header: 'X-Key',
      });

      const changed: AxiosResponse = await forge.updateMcpServer(server.id, {
        auth_type: 'bearer',
      });

      const back: AxiosResponse = await forge.updateMcpServer(server.id, { auth_type: 'header' });

      expect(answerOf(changed)).toEqual({ status: HttpStatusCodes.OK, body: serverOf() });
      expect(answerOf(back)).toEqual(refusalOf('auth_header is required when auth_type is header'));
    });

    it('should change the header alone of one that has one', async function () {
      const { id }: McpServer = await forge.addMcpServer({
        auth_type: 'header',
        auth_header: 'X-Key',
      });

      const changed: AxiosResponse = await forge.updateMcpServer(id, { auth_header: 'X-Other' });

      expect(answerOf(changed)).toEqual({
        status: HttpStatusCodes.OK,
        body: serverOf({ auth_type: 'header', auth_header: 'X-Other' }),
      });
    });

    it('should change bearer to header with an auth_header', async function () {
      const { id }: McpServer = await forge.addMcpServer();
      const auth: Partial<McpServer> = { auth_type: 'header', auth_header: 'X-Key' };
      const changed: AxiosResponse = await forge.updateMcpServer(id, auth);

      expect(answerOf(changed)).toEqual({ status: HttpStatusCodes.OK, body: serverOf(auth) });
    });

    it.each<{
      name: string;
      saved: Partial<CreateMcpServerInput>;
      change: object;
      description: string;
    }>([
      {
        name: 'a header for a saved bearer',
        saved: {},
        change: { auth_header: 'X-Key' },
        description: 'auth_header is only for a server whose auth_type is header',
      },
      {
        name: 'bearer with a header',
        saved: { auth_type: 'header', auth_header: 'X-Key' },
        change: { auth_type: 'bearer', auth_header: 'X-Key' },
        description: 'auth_header is only for a server whose auth_type is header',
      },
      {
        name: 'a refused header',
        saved: { auth_type: 'header', auth_header: 'X-Key' },
        change: { auth_header: 'Host' },
        description: 'auth_header cannot be Host: it belongs to the connection or the MCP protocol',
      },
    ])('should refuse $name in an edit', async function ({ saved, change, description }) {
      const server: McpServer = await forge.addMcpServer(saved);
      const changed: AxiosResponse = await forge.updateMcpServer(server.id, change);
      const listed: Answer = await list();

      expect(answerOf(changed)).toEqual(refusalOf(description));
      expect(listed).toEqual(listOf([server]));
    });

    it('should never leave bearer with a header after two edits at the same time', async function () {
      const { id }: McpServer = await forge.addMcpServer({
        auth_type: 'header',
        auth_header: 'X-Key',
      });

      const [toBearer, toOther]: AxiosResponse[] = await Promise.all([
        forge.updateMcpServer(id, { auth_type: 'bearer' }),
        forge.updateMcpServer(id, { auth_header: 'X-Other' }),
      ]);

      const listed: Answer = await list();
      const possible: Answer[] = [
        {
          status: HttpStatusCodes.OK,
          body: serverOf({ auth_type: 'header', auth_header: 'X-Other' }),
        },
        refusalOf('auth_header is only for a server whose auth_type is header'),
      ];

      expect(answerOf(toBearer)).toEqual({ status: HttpStatusCodes.OK, body: serverOf() });
      expect(possible).toContainEqual(answerOf(toOther));
      expect(listed).toEqual(listOf([serverOf({ id })]));
    });

    it('should never leave header without a header after two edits at the same time', async function () {
      const { id }: McpServer = await forge.addMcpServer({
        auth_type: 'header',
        auth_header: 'X-Key',
      });

      const [toBearer, toHeader]: AxiosResponse[] = await Promise.all([
        forge.updateMcpServer(id, { auth_type: 'bearer' }),
        forge.updateMcpServer(id, { auth_type: 'header' }),
      ]);

      const listed: Answer = await list();
      const possible: Answer[] = [
        {
          status: HttpStatusCodes.OK,
          body: serverOf({ auth_type: 'header', auth_header: 'X-Key' }),
        },
        refusalOf('auth_header is required when auth_type is header'),
      ];

      expect(answerOf(toBearer)).toEqual({ status: HttpStatusCodes.OK, body: serverOf() });
      expect(possible).toContainEqual(answerOf(toHeader));
      expect(listed).toEqual(listOf([serverOf({ id })]));
    });
  });

  describe('When the input is wrong', function () {
    // NOTE: in every refused token, so an answer that repeats a part of one shows
    const part: string = 'secret';

    it.each([
      { name: 'http', sent: 'http://mcp.acme.example', description: urlPattern },
      { name: 'no URL', sent: 'mcp.acme.example', description: urlPattern },
      { name: 'a fragment', sent: 'https://mcp.acme.example/#top', description: urlPattern },
      { name: 'a space', sent: 'https://mcp.acme.example/a b', description: urlPattern },
      { name: 'U+0000', sent: 'https://mcp.acme.example/\u0000', description: urlPattern },
      { name: 'no host', sent: 'https://?', description: urlRefusal },
      { name: 'a user', sent: 'https://maya@mcp.acme.example', description: urlRefusal },
      { name: 'a password', sent: 'https://maya:pw@mcp.acme.example', description: urlRefusal },
      {
        name: 'more than 2048 characters',
        sent: 'https://mcp.acme.example/'.padEnd(2_049, 'a'),
        description: '["body/url should NOT be longer than 2048 characters"]',
      },
    ])('should refuse a url with $name', async function ({ sent, description }) {
      const server: McpServer = await forge.addMcpServer({ name: 'other' });
      const added: AxiosResponse = await forge.createMcpServer({ url: sent });
      const changed: AxiosResponse = await forge.updateMcpServer(server.id, { url: sent });
      const listed: Answer = await list();
      const refused: Answer = refusalOf(description);

      expect([answerOf(added), answerOf(changed)]).toEqual([refused, refused]);
      expect(listed).toEqual(listOf([server]));
    });

    it('should take a url of 2048 characters, with a query and a scheme in capitals', async function () {
      const sent: string = 'HTTPS://mcp.acme.example/mcp?team=a'.padEnd(2_048, 'a');
      const added: AxiosResponse = await forge.createMcpServer({ url: sent });

      expect(answerOf(added)).toEqual({
        status: HttpStatusCodes.CREATED,
        body: serverOf({ url: sent }),
      });
    });

    it.each([
      { header: 'HOST' },
      { header: 'cookie' },
      { header: 'Content-Length' },
      { header: 'content-TYPE' },
      { header: 'Transfer-Encoding' },
      { header: 'connection' },
      { header: 'Accept' },
      { header: 'MCP-Session-Id' },
      { header: 'mcp-protocol-version' },
    ])('should refuse the header $header', async function ({ header }) {
      const added: AxiosResponse = await forge.createMcpServer({
        auth_type: 'header',
        auth_header: header,
      });

      expect(answerOf(added)).toEqual(
        refusalOf(
          `auth_header cannot be ${header}: it belongs to the connection or the MCP protocol`,
        ),
      );
    });

    it.each<{ name: string; auth: Partial<CreateMcpServerInput>; description: string }>([
      {
        name: 'no header for header',
        auth: { auth_type: 'header' },
        description: 'auth_header is required when auth_type is header',
      },
      {
        name: 'a header for bearer',
        auth: { auth_type: 'bearer', auth_header: 'X-Api-Key' },
        description: 'auth_header is only for a server whose auth_type is header',
      },
      {
        name: 'a header with a line break',
        auth: { auth_type: 'header', auth_header: 'X-Api-Key\n' },
        description: '["body/auth_header should match pattern \\"^[A-Za-z0-9_-]{1,100}$\\""]',
      },
    ])('should refuse $name', async function ({ auth, description }) {
      const added: AxiosResponse = await forge.createMcpServer(auth);

      expect(answerOf(added)).toEqual(refusalOf(description));
    });

    it.each([
      { name: '7 characters', token: `${part}1`, description: tokenRefusal },
      {
        name: '7 characters after Bearer',
        token: `Bearer ${part}1`,
        description: tokenRefusal,
      },
      { name: '4097 characters', token: part.padEnd(4_097, 'a'), description: tokenRefusal },
      {
        name: 'more characters than swagger takes',
        token: part.padEnd(4_104, 'a'),
        description: '["body/token should NOT be longer than 4103 characters"]',
      },
      { name: 'a space', token: `${part} ${part}`, description: tokenRefusal },
      { name: 'a line break inside', token: `${part}\n${part}`, description: tokenRefusal },
      { name: 'a line break at the end', token: `${part}${part}\n`, description: tokenRefusal },
      { name: 'a letter that is not ASCII', token: `${part}${part}é`, description: tokenRefusal },
    ])('should refuse a token of $name, and never repeat it', async function (row) {
      const { token, description }: typeof row = row;
      const server: McpServer = await forge.addMcpServer({ name: 'other' });
      const added: AxiosResponse = await forge.createMcpServer({ token });
      const changed: AxiosResponse = await forge.updateMcpServer(server.id, { token });
      const listed: Answer = await list();
      const refused: Answer = refusalOf(description);
      const answers: string = JSON.stringify([added.data, changed.data]);

      expect([answerOf(added), answerOf(changed)]).toEqual([refused, refused]);
      expect(answers).not.toContain(part);
      expect(listed).toEqual(listOf([server]));
    });

    // NOTE: a Buffer, as axios would turn a text that is not JSON into a JSON string
    it('should not repeat a token sent without its quotes', async function () {
      const body: Buffer = Buffer.from(`{"token":${part}${part}}`);
      const response: AxiosResponse = await forge.client.post(url, body, {
        headers: { ...admin, 'content-type': 'application/json' },
      });

      expect(answerOf(response)).toEqual(refusalOf('The body is not valid JSON'));
    });

    it.each([{ method: 'post' }, { method: 'patch' }])(
      'should not repeat a token sent as a form with $method',
      async function ({ method }) {
        const { id }: McpServer = await forge.addMcpServer({ name: 'other' });
        const path: string = isPatch(method) ? `${url}/${id}` : url;
        const response: AxiosResponse = await forge.client.request({
          method,
          url: path,
          data: JSON.stringify({ token: `${part}${part}` }),
          headers: { ...admin, 'content-type': 'application/x-www-form-urlencoded' },
        });

        expect(answerOf(response)).toEqual({
          status: HttpStatusCodes.UNSUPPORTED_MEDIA_TYPE,
          body: { description: 'The body must be application/json' },
        });
      },
    );

    it.each([{ method: 'patch' }, { method: 'delete' }])(
      'should refuse an id that is no UUID to $method',
      async function ({ method }) {
        const response: AxiosResponse = await forge.client.request({
          method,
          url: `${url}/acme-docs`,
          data: { enabled: false },
          headers: admin,
        });

        expect(answerOf(response)).toEqual(refusalOf('["path/id should match format \\"uuid\\""]'));
      },
    );

    it.each([
      { name: '8 characters', token: `${part}12` },
      { name: '4096 characters', token: part.padEnd(4_096, 'a') },
      { name: '4096 characters after Bearer', token: `Bearer ${part.padEnd(4_096, 'a')}` },
      { name: 'bearer in lower case in front', token: `bearer ${part}12` },
    ])('should take a token of $name', async function ({ token }) {
      const added: AxiosResponse = await forge.createMcpServer({ token });

      expect(answerOf(added)).toEqual({ status: HttpStatusCodes.CREATED, body: serverOf() });
    });

    it.each([
      { name: 'an empty name', change: { name: '' }, description: namePattern },
      { name: 'a name in capitals', change: { name: 'Acme' }, description: namePattern },
      { name: 'a name that starts with -', change: { name: '-acme' }, description: namePattern },
      {
        name: 'a name of 41 characters',
        change: { name: 'a'.repeat(41) },
        description: namePattern,
      },
      {
        name: 'no stations',
        change: { stations: [] },
        description: '["body/stations should NOT have fewer than 1 items"]',
      },
      {
        name: 'a station without an agent',
        change: { stations: ['deploy'] },
        description:
          '["body/stations[0] should be equal to one of the allowed values [plan,build,review]"]',
      },
      {
        name: 'a station twice',
        change: { stations: ['plan', 'plan'] },
        description:
          '["body/stations should NOT have duplicate items (items ## 1 and 0 are identical)"]',
      },
      {
        name: 'an organization that is no login',
        change: { organizations: ['grey_mother'] },
        description:
          '["body/organizations[0] should match pattern \\"^[A-Za-z0-9]([A-Za-z0-9-]{0,37}[A-Za-z0-9])?$\\""]',
      },
      {
        name: 'an empty edit',
        change: {},
        description: '["body should NOT have fewer than 1 properties"]',
      },
      {
        name: 'a read-only field',
        change: { token_set: false },
        description: '["body should NOT have additional properties \'token_set\'"]',
      },
    ])('should refuse $name in an edit', async function ({ change, description }) {
      const server: McpServer = await forge.addMcpServer();
      const changed: AxiosResponse = await forge.updateMcpServer(server.id, change);
      const listed: Answer = await list();

      expect(answerOf(changed)).toEqual(refusalOf(description));
      expect(listed).toEqual(listOf([server]));
    });

    it('should need a name, a url, a way to sign in, a token and stations', async function () {
      const response: AxiosResponse = await forge.client.post(url, {}, { headers: admin });
      const missing: string[] = ['name', 'url', 'auth_type', 'token', 'stations'].map(
        (field) => `"body should have required property '${field}'"`,
      );

      expect(answerOf(response)).toEqual(refusalOf(`[${missing.join(',')}]`));
    });
  });
});
