import {
  Permission,
  ROLE_PERMISSIONS,
  Role,
  ROLES,
  User,
} from '../../src/servers/users/users.types';
import { sessions, users } from '../../src/integrations/postgres/postgres.definitions';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { GitHubClient } from '../../src/integrations/github/github.client';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { CreateTicketInput } from '../../src/servers/tickets/tickets.types';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Postgres } from '../../src/integrations/postgres/postgres.types';
import { OidcClient } from '../../src/integrations/oidc/oidc.client';
import { AuthService } from '../../src/servers/auth/auth.service';
import { UsersModel } from '../../src/servers/users/users.model';
import { LoginStart } from '../../src/servers/auth/auth.types';
import { AuthModel } from '../../src/servers/auth/auth.model';
import { buildPipeline, buildTicketInput } from '../utils/builders';
import axios, { AxiosInstance, AxiosResponse } from 'axios';
import { FakePerson, OidcFake } from '../utils/oidc';
import { createApplication } from '../../src/app';
import { drizzle } from 'drizzle-orm/node-postgres';
import HttpStatusCodes from 'http-status-codes';
import { createServer, Server } from 'http';
import { inArray, like } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { AddressInfo } from 'net';
import { vi } from 'vitest';
import { Pool } from 'pg';
import Koa, { Context } from 'koa';

const PUBLIC_URL: string = 'https://forge.example.com';
const DOMAIN: string = `${randomUUID()}.example.com`;
const ADMIN: string = `admin@${DOMAIN}`;

const signIn: Record<string, unknown> = vi.hoisted(() => ({}));

// NOTE: the running app has sign-in off (.env), so these tests serve their own with it on
vi.mock('../../src/helpers/env', async (importOriginal) => {
  const { env }: { env: object } = await importOriginal();

  return { env: Object.assign(signIn, env, { AUTH_DISABLED: false, LOG_LEVEL: 'silent' }) };
});

// NOTE: it looks for the package.json of the program that loaded it, which vitest has not
vi.mock('prometheus-api-metrics', () => ({
  // NOTE: like the real one: it answers /metrics and goes on to the next middleware all the same
  koaMiddleware: () => (ctx: Context, next: () => Promise<void>) => {
    if (ctx.path === '/metrics') ctx.body = 'metrics';

    return next();
  },
}));

interface RouteLayer {
  path: string;
  methods: string[];
}

interface Route {
  method: string;
  path: string;
}

describe('Signing in and roles', function () {
  const provider: OidcFake = new OidcFake();
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db: Postgres = drizzle(pool);
  const usersModel: UsersModel = new UsersModel(db);
  const authModel: AuthModel = new AuthModel(db);
  const ticketsModel: TicketsModel = new TicketsModel(db);

  let client: AxiosInstance;
  let server: Server;
  let app: Koa;

  function emailOf(name: string): string {
    return `${name}-${randomUUID()}@${DOMAIN}`;
  }

  function buildPerson(overrides: Partial<FakePerson> = {}): FakePerson {
    return {
      sub: randomUUID(),
      email: emailOf('maya'),
      email_verified: true,
      name: 'Maya Levi',
      ...overrides,
    };
  }

  // NOTE: the name=value pairs to send back, from the cookies an answer sets
  function cookiesOf({ headers }: AxiosResponse): string {
    const set: string[] = headers['set-cookie'] ?? [];

    return set.map((cookie) => cookie.split(';')[0]).join('; ');
  }

  // NOTE: the whole way through the browser: forge, the provider, and back
  async function signInAs(person: FakePerson): Promise<AxiosResponse> {
    provider.person = person;

    const login: AxiosResponse = await client.get('v1/auth/login');
    const authorized: AxiosResponse = await client.get(login.headers.location);
    const back: URL = new URL(authorized.headers.location);

    expect(`${back.origin}${back.pathname}`).toBe(`${PUBLIC_URL}/api/v1/auth/callback`);

    return client.get(`v1/auth/callback${back.search}`, { headers: { cookie: cookiesOf(login) } });
  }

  async function userWith(role: Role): Promise<{ user: User; headers: Record<string, string> }> {
    const person: FakePerson = buildPerson();

    await usersModel.invite({ email: person.email, role }, ADMIN);

    const user: User | undefined = await usersModel.signIn({ ...person, subject: person.sub });

    if (!user) throw new Error('The person could not sign in');

    const token: string = await authModel.createSession(user.id);

    return { user, headers: headersWith(`__Host-forge-session=${token}`) };
  }

  function headersWith(cookie: string): Record<string, string> {
    return { cookie, origin: PUBLIC_URL, 'x-request-id': randomUUID() };
  }

  function answerOf({ status, data }: AxiosResponse): { status: number; body: unknown } {
    return { status, body: data };
  }

  beforeAll(async function () {
    Object.assign(signIn, {
      PUBLIC_URL,
      OIDC_ISSUER_URL: await provider.start(),
      OIDC_CLIENT_ID: provider.clientId,
      OIDC_CLIENT_SECRET: 'secret',
      ADMIN_EMAILS: [ADMIN],
    });

    const artifactsModel: ArtifactsModel = new ArtifactsModel(db);
    const producer = { publish: vi.fn(), send: vi.fn() } as unknown as KafkaProducer;
    const ticketsService: TicketsService = new TicketsService(
      ticketsModel,
      artifactsModel,
      producer,
      {} as GitHubClient,
      buildPipeline(),
    );

    app = await createApplication(
      ticketsModel,
      ticketsService,
      artifactsModel,
      new PipelineService(),
      usersModel,
      new AuthService(authModel, usersModel, new OidcClient()),
    );

    server = createServer((req, res) => void app.callback()(req, res));
    await new Promise<void>((resolve) => server.listen(0, resolve));

    const { port } = server.address() as AddressInfo;

    client = axios.create({
      baseURL: `http://localhost:${port}`,
      maxRedirects: 0,
      validateStatus: () => true,
    });
  });

  afterAll(async function () {
    await db.delete(users).where(like(users.email, `%@${DOMAIN}`));
    await provider.stop();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  afterEach(function () {
    provider.nonce = undefined;
  });

  describe('When signing in', function () {
    it('should sign an invited person in, ignoring the case of their email', async function () {
      const person: FakePerson = buildPerson();

      await usersModel.invite({ email: person.email, role: 'approver' }, ADMIN);

      const response: AxiosResponse = await signInAs({
        ...person,
        email: person.email.toUpperCase(),
      });

      const me: AxiosResponse = await client.get('v1/users/me', {
        headers: headersWith(cookiesOf(response)),
      });

      expect(response.headers.location).toBe(`${PUBLIC_URL}/`);
      expect(answerOf(me)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id: expect.any(String),
          email: person.email,
          name: person.name,
          role: 'approver',
          permissions: ROLE_PERMISSIONS.approver,
        },
      });
    });

    it('should keep the session in a cookie only https and this host can have', async function () {
      const response: AxiosResponse = await signInAs(buildPerson({ email: ADMIN, sub: 'admin' }));
      const session: string | undefined = response.headers['set-cookie']?.find((cookie) =>
        cookie.startsWith('__Host-forge-session='),
      );

      const token: string = session?.split(';')[0].split('=')[1] ?? '';
      const stored = await db.select({ id: sessions.id }).from(sessions);

      expect(session).toMatch(/; path=\/; expires=[^;]+; samesite=lax; secure; httponly$/i);
      expect(stored).not.toContainEqual({ id: token });
    });

    it('should make an email of ADMIN_EMAILS an admin without an invite', async function () {
      const response: AxiosResponse = await signInAs(buildPerson({ email: ADMIN, sub: 'admin' }));
      const me: AxiosResponse = await client.get('v1/users/me', {
        headers: headersWith(cookiesOf(response)),
      });

      expect(me.data).toMatchObject({ email: ADMIN, role: 'admin' });
    });

    it.each([
      { name: 'was not invited', prepare: async () => {} },
      {
        name: 'was removed',
        prepare: async ({ email }: FakePerson) => {
          const { id }: User = await usersModel.invite({ email, role: 'admin' }, ADMIN);

          await usersModel.update(id, { status: 'disabled' });
        },
      },
      {
        name: 'has the email of another account that signed in before',
        prepare: async ({ email }: FakePerson) => {
          await usersModel.invite({ email, role: 'admin' }, ADMIN);
          await usersModel.signIn({ email, subject: randomUUID() });
        },
      },
    ])('should refuse a person who $name', async function ({ prepare }) {
      const person: FakePerson = buildPerson();

      await prepare(person);

      const { headers }: AxiosResponse = await signInAs(person);

      expect(headers.location).toBe(`${PUBLIC_URL}/?signin=no_access`);
      expect(String(headers['set-cookie'])).not.toContain('forge-session');
    });

    it.each([
      { name: 'an email the provider has not verified', verified: false },
      { name: 'an email the provider says nothing about', verified: undefined },
    ])('should refuse $name', async function ({ verified }) {
      const person: FakePerson = buildPerson({ email_verified: verified });

      await usersModel.invite({ email: person.email, role: 'admin' }, ADMIN);

      const { headers }: AxiosResponse = await signInAs(person);

      expect(headers.location).toBe(`${PUBLIC_URL}/?signin=failed`);
    });

    it('should refuse an answer made for another sign-in', async function () {
      provider.nonce = 'from-another-sign-in';

      const { headers }: AxiosResponse = await signInAs(
        buildPerson({ email: ADMIN, sub: 'admin' }),
      );

      expect(headers.location).toBe(`${PUBLIC_URL}/?signin=failed`);
    });

    it.each([
      { name: 'without the cookie of the sign-in', cookie: () => '' },
      { name: 'in another browser', cookie: (login: AxiosResponse) => cookiesOf(login) },
    ])('should refuse a callback $name', async function ({ cookie }) {
      provider.person = buildPerson({ email: ADMIN, sub: 'admin' });

      const [login, other]: AxiosResponse[] = await Promise.all([
        client.get('v1/auth/login'),
        client.get('v1/auth/login'),
      ]);

      const authorized: AxiosResponse = await client.get(login.headers.location);
      const { search }: URL = new URL(authorized.headers.location);
      const { headers }: AxiosResponse = await client.get(`v1/auth/callback${search}`, {
        headers: { cookie: cookie(other) },
      });

      expect(headers.location).toBe(`${PUBLIC_URL}/?signin=failed`);
    });

    it('should end the session on sign-out', async function () {
      const { headers } = await userWith('viewer');
      const out: AxiosResponse = await client.delete('v1/auth/session', { headers });
      const me: AxiosResponse = await client.get('v1/users/me', { headers });

      expect(out.status).toBe(HttpStatusCodes.NO_CONTENT);
      expect(me.status).toBe(HttpStatusCodes.UNAUTHORIZED);
    });

    it('should let an email added to ADMIN_EMAILS back in as an admin, also when it was removed', async function () {
      const person: FakePerson = buildPerson();
      const { id }: User = await usersModel.invite({ email: person.email, role: 'viewer' }, ADMIN);

      await usersModel.update(id, { status: 'disabled' });
      signIn.ADMIN_EMAILS = [ADMIN, person.email];

      const response: AxiosResponse = await signInAs(person);
      const me: AxiosResponse = await client.get('v1/users/me', {
        headers: headersWith(cookiesOf(response)),
      });

      signIn.ADMIN_EMAILS = [ADMIN];

      expect(me.data).toMatchObject({ id, role: 'admin' });
    });

    it('should send the person back when the provider does not answer', async function () {
      const url: unknown = signIn.OIDC_ISSUER_URL;

      signIn.OIDC_ISSUER_URL = 'http://localhost:1';

      const start: LoginStart | undefined = await new AuthService(
        authModel,
        usersModel,
        new OidcClient(),
      ).startLogin({ context: {} } as Context);

      signIn.OIDC_ISSUER_URL = url;

      expect(start).toBeUndefined();
    });

    it('should refuse a session that expired', async function () {
      const { user, headers } = await userWith('viewer');

      await db
        .update(sessions)
        .set({ expires: Date.now() - 1 })
        .where(inArray(sessions.user_id, [user.id]));

      const me: AxiosResponse = await client.get('v1/users/me', { headers });

      expect(me.status).toBe(HttpStatusCodes.UNAUTHORIZED);
    });
  });

  describe('When nobody is signed in', function () {
    // NOTE: the only routes that answer without a session; add to it only on purpose
    const open: string[] = [
      'GET /health',
      'POST /v1/hooks/github',
      'GET /v1/auth/login',
      'GET /v1/auth/callback',
      'DELETE /v1/auth/session',
      'GET /v1/tickets/:id/runs/:run_id/prompt',
      'PATCH /v1/tickets/:id/runs/:run_id',
    ];

    function routes(): Route[] {
      return app.middleware
        .flatMap((middleware) => ('router' in middleware ? [middleware.router] : []))
        .flatMap((router) => (router as { stack: RouteLayer[] }).stack)
        .flatMap(({ path, methods }) => methods.map((method) => ({ method, path })))
        .filter(({ method }) => method !== 'HEAD');
    }

    it('should answer 401 on every other route, whatever X-User-Id says', async function () {
      const closed: Route[] = routes().filter(
        ({ method, path }) => !open.includes(`${method} ${path}`),
      );

      const statuses = await Promise.all(
        closed.map(async ({ method, path }) => {
          const url: string = path.replace(/:\w+/g, randomUUID());
          const { status }: AxiosResponse = await client.request({
            method,
            url,
            headers: { 'x-user-id': ADMIN, 'x-request-id': randomUUID(), origin: PUBLIC_URL },
          });

          return `${method} ${path} ${status}`;
        }),
      );

      expect(closed.length).toBeGreaterThan(15);
      expect(statuses).toEqual(closed.map(({ method, path }) => `${method} ${path} 401`));
    });

    it('should still answer Prometheus', async function () {
      const { status, data }: AxiosResponse = await client.get('metrics');

      expect({ status, data }).toEqual({ status: HttpStatusCodes.OK, data: 'metrics' });
    });

    it('should let an agent read one ticket, and nothing else', async function () {
      const headers: Record<string, string> = { 'x-user-id': '*', 'x-request-id': randomUUID() };
      const id: string = randomUUID();
      const read: AxiosResponse = await client.get(`v1/tickets/${id}`, { headers });
      const list: AxiosResponse = await client.get('v1/tickets', { headers });
      const removed: AxiosResponse = await client.delete(`v1/tickets/${id}`, { headers });

      expect([read.status, list.status, removed.status]).toEqual([404, 401, 401]);
    });
  });

  describe('When a person does something', function () {
    const id: string = randomUUID();
    const actions: { method: string; url: string; permission: Permission; data?: unknown }[] = [
      { method: 'POST', url: 'v1/tickets', permission: 'tickets:write' },
      { method: 'PATCH', url: `v1/tickets/${id}`, permission: 'tickets:write' },
      { method: 'DELETE', url: `v1/tickets/${id}`, permission: 'tickets:delete' },
      { method: 'POST', url: `v1/tickets/${id}/artifacts`, permission: 'artifacts:write' },
      { method: 'DELETE', url: `v1/tickets/${id}/artifacts/${id}`, permission: 'artifacts:write' },
      { method: 'PATCH', url: `v1/gates/${id}`, permission: 'gates:decide' },
      { method: 'POST', url: 'v1/artifacts', permission: 'artifacts:write' },
      { method: 'DELETE', url: `v1/artifacts/${id}`, permission: 'artifacts:delete' },
      { method: 'POST', url: 'v1/users', permission: 'users:manage' },
      { method: 'PATCH', url: `v1/users/${id}`, permission: 'users:manage' },
    ];

    it.each(ROLES.map((role) => ({ role })))(
      'should allow a $role only what the role can do',
      async function ({ role }) {
        const { headers } = await userWith(role);
        // NOTE: an allowed request goes on to its empty body or unknown id: 400 or 404, never 403
        const answers = await Promise.all(
          actions.map(async ({ method, url }) => {
            const { status }: AxiosResponse = await client.request({ method, url, headers });

            return { method, url, refused: status === HttpStatusCodes.FORBIDDEN };
          }),
        );

        expect(answers).toEqual(
          actions.map(({ method, url, permission }) => ({
            method,
            url,
            refused: !ROLE_PERMISSIONS[role].includes(permission),
          })),
        );
      },
    );

    it('should save what they do under their own email, whatever X-User-Id says', async function () {
      const { user, headers } = await userWith('member');
      const created: AxiosResponse = await client.post(
        'v1/tickets',
        { ...buildTicketInput(), status: 'ready' },
        { headers: { ...headers, 'x-user-id': ADMIN } },
      );

      await ticketsModel.deleteById(created.data.id);

      expect(created.status).toBe(HttpStatusCodes.CREATED);
      expect(created.data.user_id).toBe(user.email);
    });

    it.each([
      { name: 'another site', origin: 'https://evil.example.com' },
      { name: 'a page it does not know', origin: undefined },
    ])('should refuse a change sent from $name', async function ({ origin }) {
      const { headers } = await userWith('admin');
      const response: AxiosResponse = await client.delete(`v1/tickets/${id}`, {
        headers: { ...headers, origin },
      });

      expect(response.status).toBe(HttpStatusCodes.FORBIDDEN);
    });

    it('should let only an approver set a risk that opens no gate', async function () {
      const input: CreateTicketInput = {
        ...buildTicketInput(),
        status: 'ready',
        risk: { level: 'R3', reason: 'Touches checkout' },
      };

      const member = await userWith('member');
      const approver = await userWith('approver');
      const ungated = { risk: { level: 'R0', reason: 'Only a comment' } };
      const { data: ticket }: AxiosResponse = await client.post('v1/tickets', input, {
        headers: member.headers,
      });

      const url: string = `v1/tickets/${ticket.id}`;
      const created: AxiosResponse = await client.post(
        'v1/tickets',
        { ...input, ...ungated },
        { headers: member.headers },
      );

      const edited: AxiosResponse = await client.patch(url, ungated, { headers: member.headers });
      const approved: AxiosResponse = await client.patch(url, ungated, {
        headers: approver.headers,
      });

      const rewrite = { description: 'Something nobody approved' };
      const rewritten: AxiosResponse = await client.patch(url, rewrite, {
        headers: member.headers,
      });
      const ordered: AxiosResponse = await client.patch(
        url,
        { priority: 'high' },
        { headers: member.headers },
      );
      const gated: AxiosResponse = await client.patch(
        url,
        { ...rewrite, risk: { level: 'R1' } },
        { headers: member.headers },
      );

      await ticketsModel.deleteById(ticket.id);

      expect([created.status, edited.status, approved.status]).toEqual([403, 403, 200]);
      expect([rewritten.status, ordered.status, gated.status]).toEqual([403, 200, 200]);
    });
  });

  describe('When an admin manages people', function () {
    it('should invite a person once', async function () {
      const { user, headers } = await userWith('admin');
      const email: string = emailOf('Noa');
      const body = { email, role: 'member' };
      const first: AxiosResponse = await client.post('v1/users', body, { headers });
      const again: AxiosResponse = await client.post('v1/users', body, { headers });

      expect(answerOf(first)).toEqual({
        status: HttpStatusCodes.CREATED,
        body: {
          id: expect.any(String),
          email: email.toLowerCase(),
          role: 'member',
          status: 'invited',
          invited_by: user.email,
          created: expect.any(String),
          modified: expect.any(String),
        },
      });

      expect(again.status).toBe(HttpStatusCodes.CONFLICT);
    });

    it.each([
      { body: { email: 'noa', role: 'member' } },
      { body: { email: 'noa@example.com', role: 'owner' } },
      { body: { email: 'noa@example.com' } },
    ])('should reject the invite $body with 400', async function ({ body }) {
      const { headers } = await userWith('admin');
      const { status }: AxiosResponse = await client.post('v1/users', body, { headers });

      expect(status).toBe(HttpStatusCodes.BAD_REQUEST);
    });

    it('should list people to everyone signed in', async function () {
      const { user, headers } = await userWith('viewer');
      const { status, data }: AxiosResponse = await client.get('v1/users', {
        params: { limit: 50 },
        headers,
      });

      expect(status).toBe(HttpStatusCodes.OK);
      expect(data.metadata).toMatchObject({ limit: 50, page: 1 });
      expect(JSON.stringify(data)).not.toContain('subject');
      expect(data.data.length === 50 || data.data.some(({ id }: User) => id === user.id)).toBe(
        true,
      );
    });

    it('should count a role change from the next request', async function () {
      const admin = await userWith('admin');
      const { user, headers } = await userWith('viewer');

      await client.patch(`v1/users/${user.id}`, { role: 'approver' }, { headers: admin.headers });

      const me: AxiosResponse = await client.get('v1/users/me', { headers });

      expect(me.data).toMatchObject({ role: 'approver' });
    });

    it('should end the sessions of a person it removes, and not bring them back', async function () {
      const admin = await userWith('admin');
      const { user, headers } = await userWith('member');
      const url: string = `v1/users/${user.id}`;

      await client.patch(url, { status: 'disabled' }, { headers: admin.headers });

      const removed: AxiosResponse = await client.get('v1/users/me', { headers });
      const restored: AxiosResponse = await client.patch(
        url,
        { status: 'active' },
        { headers: admin.headers },
      );

      const after: AxiosResponse = await client.get('v1/users/me', { headers });

      expect(restored.data).toMatchObject({ role: 'member', status: 'invited' });
      expect([removed.status, after.status]).toEqual([401, 401]);
    });

    it('should let a restored person in with a new account of the same email', async function () {
      const admin = await userWith('admin');
      const { user } = await userWith('member');
      const url: string = `v1/users/${user.id}`;
      const person: FakePerson = buildPerson({ email: user.email });
      const before: AxiosResponse = await signInAs(person);

      await client.patch(url, { status: 'disabled' }, { headers: admin.headers });
      await client.patch(url, { status: 'active' }, { headers: admin.headers });

      const after: AxiosResponse = await signInAs(person);

      expect(before.headers.location).toBe(`${PUBLIC_URL}/?signin=no_access`);
      expect(after.headers.location).toBe(`${PUBLIC_URL}/`);
    });

    it('should restore a person who never signed in as invited', async function () {
      const { headers } = await userWith('admin');
      const invited: User = await usersModel.invite(
        { email: emailOf('dan'), role: 'viewer' },
        ADMIN,
      );
      const url: string = `v1/users/${invited.id}`;

      await client.patch(url, { status: 'disabled' }, { headers });

      const { data }: AxiosResponse = await client.patch(url, { status: 'active' }, { headers });

      expect(data.status).toBe('invited');
    });

    it('should refuse changes to their own access and to the admins of ADMIN_EMAILS', async function () {
      const { user, headers } = await userWith('admin');

      await usersModel.ensureAdmin(ADMIN);

      const { data } = await usersModel.list({ page: 1, limit: 10_000, offset: 0 } as never);
      const fixed: User | undefined = data.find(({ email }) => email === ADMIN);
      const statuses: number[] = await Promise.all(
        [user.id, fixed?.id].map(async (target) => {
          const response: AxiosResponse = await client.patch(
            `v1/users/${target}`,
            { role: 'viewer' },
            { headers },
          );

          return response.status;
        }),
      );

      expect(statuses).toEqual([HttpStatusCodes.CONFLICT, HttpStatusCodes.CONFLICT]);
    });
  });
});
