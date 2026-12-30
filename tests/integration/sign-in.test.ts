import { CreateTicketInput, Ticket } from '../../src/servers/tickets/tickets.types';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { Role, ROLES, User } from '../../src/servers/users/users.types';
import { CreateArtifactInput, Artifact } from '../../src/servers/artifacts/artifacts.types';
import { OidcClient } from '../../src/integrations/oidc/oidc.client';
import { buildArtifactInput, buildPipeline, buildTicketInput } from '../utils/builders';
import { AuthService } from '../../src/servers/auth/auth.service';
import { UsersModel } from '../../src/servers/users/users.model';
import { SignInStep } from '../../src/servers/auth/auth.types';
import { AuthModel } from '../../src/servers/auth/auth.model';
import { SignInForge, SignedIn } from '../utils/sign-in';
import { buildSignInApp, signInSettings } from '../utils/sign-in-app';
import { FakePerson, OidcFake } from '../utils/oidc';
import { ticketCap } from '../utils/pipeline';
import Koa, { Middleware, Context, Next } from 'koa';
import { logger } from '../../src/helpers/logger';
import HttpStatusCodes from 'http-status-codes';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import { vi, Mock } from 'vitest';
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
vi.mock('prometheus-api-metrics', () => {
  function isMetrics(path: string): boolean {
    const metrics: boolean = path === '/metrics';

    return metrics;
  }

  // NOTE: like the real one: it answers /metrics and goes on to the next middleware all the same
  function koaMiddleware(): Middleware {
    return async (ctx: Context, next: Next): Promise<void> => {
      if (isMetrics(ctx.path)) ctx.body = 'metrics';

      await next();
    };
  }

  return { koaMiddleware };
});

describe('Signing in and roles', function () {
  interface RouteLayer {
    path: string;
    methods: string[];
  }

  interface Answer {
    status: number;
    body: unknown;
  }

  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pipeline: Pipeline = buildPipeline();
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const home: string = `${forge.publicUrl}/`;
  const approverPermissions: string[] = [
    'tickets:write',
    'artifacts:write',
    'gates:decide',
    'risks:ungate',
  ];

  const adminPermissions: string[] = [
    ...approverPermissions,
    'tickets:delete',
    'artifacts:delete',
    'users:manage',
    'models:manage',
    'mcp-servers:manage',
  ];

  const signedOut: Answer = {
    status: HttpStatusCodes.UNAUTHORIZED,
    body: { description: 'Sign in first' },
  };

  // NOTE: the only routes that answer without a session; add to it only on purpose
  const open: string[] = [
    'GET /health',
    'POST /v1/hooks/github',
    'GET /v1/auth/login',
    'GET /v1/auth/callback',
    'DELETE /v1/auth/session',
    'GET /.well-known/oauth-protected-resource/mcp',
    'GET /.well-known/oauth-authorization-server',
    'GET /oauth/jwks',
    'GET /oauth/authorize',
    'GET /oauth/authorize/:uid',
    'POST /oauth/token',
    'POST /oauth/revoke',
    'GET /v1/tickets/:id/runs/:run_id/instructions',
    // NOTE: these two ask for a code of the run instead of a session
    'GET /v1/tickets/:id/runs/:run_id/ai-credentials/:provider',
    'GET /v1/tickets/:id/runs/:run_id/mcp-servers',
    'PATCH /v1/tickets/:id/runs/:run_id',
    'POST /v1/tickets/:id/runs/:run_id/events',
    'GET /v1/budget',
  ];

  let settings: Record<string, unknown>;
  let app: Koa;

  function answerOf({ status, data }: AxiosResponse): Answer {
    const answer: Answer = { status, body: data };

    return answer;
  }

  function problemUrl(problem: string): string {
    const url: string = `${home}?signin=${problem}`;

    return url;
  }

  function isHead(method: string): boolean {
    const head: boolean = method === 'HEAD';

    return head;
  }

  function isRead(route: string): boolean {
    const read: boolean = route.startsWith('GET ');

    return read;
  }

  // NOTE: every route behind the sign-in, as `METHOD /path`
  function closedRoutes(): string[] {
    const routes: string[] = app.middleware
      .flatMap((middleware) => ('router' in middleware ? [middleware.router] : []))
      .flatMap((router) => (router as { stack: RouteLayer[] }).stack)
      .flatMap(({ path, methods }) =>
        methods.filter((method) => !isHead(method)).map((method) => `${method} ${path}`),
      )
      .filter((route) => !open.includes(route));

    return routes;
  }

  // NOTE: a request with no body, and an id nothing has for every id in the path
  async function request(route: string, headers: Record<string, string>): Promise<AxiosResponse> {
    const [method, path]: string[] = route.split(' ');
    const url: string = path.replace(/:\w+/g, randomUUID());
    const response: AxiosResponse = await forge.client.request({ method, url, headers });

    return response;
  }

  beforeAll(async function () {
    settings = await signInSettings(provider, forge);

    Object.assign(signIn, settings);

    app = await buildSignInApp(pool, pipeline);

    await forge.start(app);
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  afterEach(function () {
    Object.assign(signIn, settings);
    Object.assign(pipeline.risks, buildPipeline().risks);
    provider.nonce = undefined;
    vi.restoreAllMocks();
  });

  describe('When signing in', function () {
    it('should sign an invited person in, ignoring the case of their email', async function () {
      const person: FakePerson = forge.buildPerson();
      const { id }: User = await forge.invite(person.email, 'approver');
      const info: Mock = vi.spyOn(logger, 'info');
      const response: AxiosResponse = await forge.signIn({
        ...person,
        email: person.email.toUpperCase(),
      });

      const me: AxiosResponse = await forge.getMe(forge.headersOf(response));

      expect(response.headers.location).toBe(home);
      expect(answerOf(me)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id,
          email: person.email,
          name: person.name,
          role: 'approver',
          permissions: approverPermissions,
        },
      });

      expect(info).toHaveBeenCalledWith(
        { context: expect.any(Object), user: id, role: 'approver' },
        'A person signed in',
      );
    });

    it('should keep the session in a cookie only https and this host can have', async function () {
      const response: AxiosResponse = await forge.signIn(forge.admin);
      const session: string | undefined = response.headers['set-cookie']?.find((cookie) =>
        cookie.startsWith('__Host-forge-session='),
      );

      const token: string = session?.split(';')[0].split('=')[1] ?? '';
      // NOTE: straight from the database, as no API shows what forge stores of a session
      const stored: string[] = await DB.listSessionIds();

      expect(session).toMatch(/; path=\/; expires=[^;]+; samesite=lax; secure; httponly$/i);
      expect(stored).not.toContain(token);
    });

    it('should make an email of ADMIN_EMAILS an admin without an invite', async function () {
      const response: AxiosResponse = await forge.signIn(forge.admin);
      const me: AxiosResponse = await forge.getMe(forge.headersOf(response));

      expect(answerOf(me)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id: expect.any(String),
          email: forge.admin.email,
          name: forge.admin.name,
          role: 'admin',
          permissions: adminPermissions,
        },
      });
    });

    it.each([
      {
        name: 'was not invited',
        prepare: async () => ({}),
        warning: 'Refused a sign-in: no invite for this account',
      },
      {
        name: 'was removed',
        prepare: async ({ email }: FakePerson) => {
          const { id }: User = await forge.invite(email, 'admin');

          await forge.updateUser(id, { status: 'disabled' });

          return {};
        },
        warning: 'Refused a sign-in: no invite for this account',
      },
      {
        name: 'has the email of another account that signed in before',
        prepare: async ({ email }: FakePerson) => {
          const { id }: User = await forge.invite(email, 'admin');

          await forge.signIn(forge.buildPerson({ email }));

          return { user: id };
        },
        warning: 'Refused a sign-in: not the account this person first signed in with',
      },
    ])('should refuse a person who $name, and log why', async function ({ prepare, warning }) {
      const person: FakePerson = forge.buildPerson();
      const logged: object = await prepare(person);
      const warn: Mock = vi.spyOn(logger, 'warn');
      const { headers }: AxiosResponse = await forge.signIn(person);

      expect(headers.location).toBe(problemUrl('no_access'));
      expect(String(headers['set-cookie'])).not.toContain('forge-session');
      expect(warn.mock.calls).toEqual([[{ context: expect.any(Object), ...logged }, warning]]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(person.email);
    });

    it('should change nothing when it refuses another account with an email of ADMIN_EMAILS', async function () {
      const { person, headers, user }: SignedIn = await forge.signInWith('viewer');

      signIn.ADMIN_EMAILS = [forge.admin.email, person.email];

      const other: FakePerson = forge.buildPerson({ email: person.email, name: 'Another Maya' });
      const refused: AxiosResponse = await forge.signIn(other);
      const me: AxiosResponse = await forge.getMe(headers);

      expect(refused.headers.location).toBe(problemUrl('no_access'));
      expect(answerOf(me)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id: user.id,
          email: person.email,
          name: person.name,
          role: 'viewer',
          permissions: [],
        },
      });
    });

    it.each([
      { name: 'an email the provider has not verified', verified: false },
      { name: 'an email the provider says nothing about', verified: undefined },
    ])('should refuse $name', async function ({ verified }) {
      const person: FakePerson = forge.buildPerson({ email_verified: verified });

      await forge.invite(person.email, 'admin');

      const { headers }: AxiosResponse = await forge.signIn(person);

      expect(headers.location).toBe(problemUrl('failed'));
    });

    it('should refuse an answer made for another sign-in', async function () {
      provider.nonce = 'from-another-sign-in';

      const { headers }: AxiosResponse = await forge.signIn(forge.admin);

      expect(headers.location).toBe(problemUrl('failed'));
    });

    it.each([
      { name: 'without the cookie of the sign-in', cookieFrom: () => '' },
      {
        name: 'in another browser',
        cookieFrom: (login: AxiosResponse) => forge.cookiesOf(login),
      },
    ])('should refuse a callback $name', async function ({ cookieFrom }) {
      provider.person = forge.admin;

      const [login, other]: AxiosResponse[] = await Promise.all([
        forge.client.get('v1/auth/login'),
        forge.client.get('v1/auth/login'),
      ]);

      const authorized: AxiosResponse = await forge.client.get(login.headers.location);
      const { search }: URL = new URL(authorized.headers.location);
      const cookie: string = cookieFrom(other);
      const { headers }: AxiosResponse = await forge.client.get(`v1/auth/callback${search}`, {
        headers: { cookie },
      });

      expect(headers.location).toBe(problemUrl('failed'));
    });

    it('should end the session on sign-out', async function () {
      const { headers }: SignedIn = await forge.signInWith('viewer');
      const out: AxiosResponse = await forge.client.delete('v1/auth/session', { headers });
      const me: AxiosResponse = await forge.getMe(headers);

      expect(answerOf(out)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
      expect(answerOf(me)).toEqual(signedOut);
    });

    it('should let an email added to ADMIN_EMAILS back in as an admin, also when it was removed', async function () {
      const person: FakePerson = forge.buildPerson();
      const { id }: User = await forge.invite(person.email, 'viewer');

      await forge.updateUser(id, { status: 'disabled' });
      signIn.ADMIN_EMAILS = [forge.admin.email, person.email];

      const response: AxiosResponse = await forge.signIn(person);
      const me: AxiosResponse = await forge.getMe(forge.headersOf(response));

      expect(answerOf(me)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id,
          email: person.email,
          name: person.name,
          role: 'admin',
          permissions: adminPermissions,
        },
      });
    });

    // NOTE: a service of its own, as forge keeps what the provider answered at the first sign-in
    it('should send the person back when the provider does not answer', async function () {
      signIn.OIDC_ISSUER_URL = 'http://localhost:1';

      const unread: AuthService = new AuthService(
        {} as AuthModel,
        {} as UsersModel,
        new OidcClient(),
      );

      const step: SignInStep = await unread.startLogin({ context: {} } as Context);

      expect(step).toEqual({ url: problemUrl('failed') });
    });

    it('should refuse a session that expired', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('viewer');

      // NOTE: straight in the database, as no API shortens a session
      await DB.expireSessions(user.id);

      const me: AxiosResponse = await forge.getMe(headers);

      expect(answerOf(me)).toEqual(signedOut);
    });

    it.each([{ url: 'v1/auth/login' }, { url: 'v1/auth/callback' }])(
      'should answer 404 on $url when AUTH_DISABLED turns sign-in off',
      async function ({ url }) {
        Object.assign(signIn, { AUTH_DISABLED: true, PUBLIC_URL: '' });

        const response: AxiosResponse = await forge.client.get(url);

        expect(answerOf(response)).toEqual({
          status: HttpStatusCodes.NOT_FOUND,
          body: { description: 'Sign-in is off: AUTH_DISABLED is true' },
        });
      },
    );

    it('should still answer a sign-out when AUTH_DISABLED turns sign-in off', async function () {
      Object.assign(signIn, { AUTH_DISABLED: true, PUBLIC_URL: '' });

      const response: AxiosResponse = await forge.client.delete('v1/auth/session', {
        headers: { 'x-request-id': randomUUID() },
      });

      expect(answerOf(response)).toEqual({ status: HttpStatusCodes.NO_CONTENT, body: '' });
    });
  });

  describe('When nobody is signed in', function () {
    it('should answer 401 on every other route, whatever X-User-Id says', async function () {
      const routes: string[] = closedRoutes();
      const headers: Record<string, string> = {
        'x-user-id': forge.admin.email,
        'x-request-id': randomUUID(),
        origin: forge.publicUrl,
      };

      const answers: object[] = await Promise.all(
        routes.map(async (route) => {
          const response: AxiosResponse = await request(route, headers);

          return { route, ...answerOf(response) };
        }),
      );

      expect(routes.length).toBeGreaterThan(15);
      expect(answers).toEqual(routes.map((route) => ({ route, ...signedOut })));
    });

    it('should still answer Prometheus', async function () {
      const response: AxiosResponse = await forge.client.get('metrics');

      expect(answerOf(response)).toEqual({ status: HttpStatusCodes.OK, body: 'metrics' });
    });

    it('should let an agent read one ticket, and nothing else', async function () {
      const headers: Record<string, string> = { 'x-user-id': '*', 'x-request-id': randomUUID() };
      const id: string = randomUUID();
      const read: AxiosResponse = await forge.client.get(`v1/tickets/${id}`, { headers });
      const list: AxiosResponse = await forge.client.get('v1/tickets', { headers });
      const removed: AxiosResponse = await forge.client.delete(`v1/tickets/${id}`, { headers });

      expect(answerOf(read)).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${id}' does not exist` },
      });

      expect(answerOf(list)).toEqual(signedOut);
      expect(answerOf(removed)).toEqual(signedOut);
    });

    it('should let an agent create an artifact and read it, and not edit or list them', async function () {
      const headers: Record<string, string> = { 'x-user-id': '*', 'x-request-id': randomUUID() };
      const input: CreateArtifactInput = buildArtifactInput();
      const created: AxiosResponse<Artifact> = await forge.postArtifact(input, headers);
      const url: string = `v1/artifacts/${created.data.id}`;
      const read: AxiosResponse = await forge.client.get(url, { headers });
      const edited: AxiosResponse = await forge.client.patch(url, { name: 'Other' }, { headers });
      const list: AxiosResponse = await forge.client.get('v1/artifacts', { headers });
      const expected: Artifact = {
        ...input,
        id: expect.any(String),
        user_id: '*',
        created: expect.any(String),
        modified: expect.any(String),
      };

      expect(answerOf(created)).toEqual({ status: HttpStatusCodes.CREATED, body: expected });
      expect(answerOf(read)).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...created.data, tickets: [] },
      });
      expect(answerOf(edited)).toEqual(signedOut);
      expect(answerOf(list)).toEqual(signedOut);
    });

    it.each([
      {
        name: 'read the instructions of a run',
        method: 'GET',
        path: '/instructions',
        data: undefined,
      },
      { name: 'report on a run', method: 'PATCH', path: '', data: { status: 'running' } },
    ])('should let an agent pod $name', async function ({ method, path, data }) {
      const id: string = randomUUID();
      const response: AxiosResponse = await forge.client.request({
        method,
        url: `v1/tickets/${id}/runs/${randomUUID()}${path}`,
        data,
        headers: { 'x-request-id': randomUUID() },
      });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${id}' does not exist` },
      });
    });

    it('should let an agent pod send what a run did, and a viewer read it', async function () {
      const { headers }: SignedIn = await forge.signInWith('viewer');
      const { data: ticket }: AxiosResponse<Ticket> = await forge.createTicket(buildTicketInput());
      const url: string = `v1/tickets/${ticket.id}/runs/${ticket.runs[0].id}/events`;
      const event: object = {
        seq: 1,
        time: '2026-12-28T14:02:10.000Z',
        type: 'step',
        text: 'Reading how forge stores model settings',
      };

      const sent: AxiosResponse = await forge.client.post(
        url,
        { events: [event] },
        { headers: { 'x-request-id': randomUUID() } },
      );

      const read: AxiosResponse = await forge.client.get(url, { headers });

      expect([sent, read].map(answerOf)).toEqual([
        { status: HttpStatusCodes.NO_CONTENT, body: '' },
        {
          status: HttpStatusCodes.OK,
          body: { data: [event], has_events: true, kept_days: expect.any(Number) },
        },
      ]);
    });

    it('should let the runner controller read the budget', async function () {
      const { status, data: body }: AxiosResponse = await forge.client.request({
        method: 'GET',
        url: 'v1/budget',
        headers: { 'x-request-id': randomUUID() },
      });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          month: expect.any(String),
          spent_usd: expect.any(Number),
          allowed: true,
          ticket_cap_usd: ticketCap,
        },
      });
    });
  });

  describe('When a person does something', function () {
    const members: Role[] = ['member', 'approver', 'admin'];
    const approvers: Role[] = ['approver', 'admin'];
    const admins: Role[] = ['admin'];
    // NOTE: who may do what, written out and not read from ROLE_PERMISSIONS, so a wrong role there fails
    const writes: { route: string; roles: Role[] }[] = [
      { route: 'POST /v1/tickets', roles: members },
      { route: 'PATCH /v1/tickets/:id', roles: members },
      { route: 'DELETE /v1/tickets/:id', roles: admins },
      { route: 'POST /v1/tickets/:id/artifacts', roles: members },
      { route: 'DELETE /v1/tickets/:id/artifacts/:artifact_id', roles: members },
      { route: 'POST /v1/tickets/:id/plan-comments', roles: members },
      { route: 'PATCH /v1/tickets/:id/plan-comments/:comment_id', roles: members },
      { route: 'DELETE /v1/tickets/:id/plan-comments/:comment_id', roles: members },
      { route: 'PATCH /v1/gates/:id', roles: approvers },
      { route: 'POST /v1/artifacts', roles: members },
      { route: 'PATCH /v1/artifacts/:id', roles: members },
      { route: 'DELETE /v1/artifacts/:id', roles: admins },
      { route: 'POST /v1/users', roles: admins },
      { route: 'PATCH /v1/users/:id', roles: admins },
      { route: 'PUT /v1/pipeline/agents/:name/settings', roles: admins },
      { route: 'POST /v1/mcp-servers', roles: admins },
      { route: 'PATCH /v1/mcp-servers/:id', roles: admins },
      { route: 'DELETE /v1/mcp-servers/:id', roles: admins },
      { route: 'PATCH /v1/users/me', roles: [...ROLES] },
      { route: 'POST /v1/users/me/tokens', roles: [...ROLES] },
      { route: 'DELETE /v1/users/me/tokens/:id', roles: [...ROLES] },
      { route: 'POST /v1/oauth/interactions/:uid', roles: [...ROLES] },
      { route: 'PUT /v1/users/me/ai-credentials/:provider', roles: [...ROLES] },
      { route: 'DELETE /v1/users/me/ai-credentials/:provider', roles: [...ROLES] },
      { route: 'DELETE /v1/users/:id/ai-credentials/:provider', roles: admins },
      // NOTE: a session is 401 there, whatever the role: it takes personal tokens
      { route: 'POST /mcp', roles: [...ROLES] },
      { route: 'DELETE /mcp', roles: [...ROLES] },
    ];

    function isForbidden(status: number): boolean {
      const forbidden: boolean = status === HttpStatusCodes.FORBIDDEN;

      return forbidden;
    }

    it('should have a rule for every route that changes something', function () {
      const changing: string[] = closedRoutes().filter((route) => !isRead(route));
      const ruled: string[] = writes.map(({ route }) => route);

      expect(changing.toSorted()).toEqual(ruled.toSorted());
    });

    it.each(ROLES.map((role) => ({ role })))(
      'should allow a $role only what the role can do',
      async function ({ role }) {
        const { headers }: SignedIn = await forge.signInWith(role);
        const refusal: object = { description: `Your role, ${role}, cannot do this` };
        // NOTE: an allowed request goes on to its empty body or unknown id: 400 or 404, never 403
        const answers: object[] = await Promise.all(
          writes.map(async ({ route }) => {
            const { status, data }: AxiosResponse = await request(route, headers);
            const refused: unknown = isForbidden(status) ? data : undefined;

            return { route, refused };
          }),
        );

        expect(answers).toEqual(
          writes.map(({ route, roles }) => ({
            route,
            refused: roles.includes(role) ? undefined : refusal,
          })),
        );
      },
    );

    it('should save what they do under their own email, whatever X-User-Id says', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('member');
      const input: CreateTicketInput = { ...buildTicketInput(), status: 'ready' };
      const created: AxiosResponse<Ticket> = await forge.createTicket(input, {
        ...headers,
        'x-user-id': forge.admin.email,
      });

      expect(answerOf(created)).toEqual({
        status: HttpStatusCodes.CREATED,
        body: expect.objectContaining({ user_id: user.email }),
      });
    });

    it.each([
      { name: 'another site', origin: 'https://evil.example.com' },
      { name: 'a page it does not know', origin: undefined },
    ])('should refuse a change sent from $name', async function ({ origin }) {
      const { headers }: SignedIn = await forge.signInWith('admin');
      const response: AxiosResponse = await forge.client.delete(`v1/tickets/${randomUUID()}`, {
        headers: { ...headers, origin },
      });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.FORBIDDEN,
        body: { description: `Changes are only taken from ${forge.publicUrl}` },
      });
    });
  });

  describe('When a risk opens no gate', function () {
    const gated: CreateTicketInput = {
      ...buildTicketInput(),
      status: 'ready',
      risk: { level: 'R3', reason: 'Touches checkout' },
    };

    const ungated: CreateTicketInput = {
      ...gated,
      risk: { level: 'R0', reason: 'Only a comment' },
    };

    let attached: Artifact;
    let artifact: Artifact;
    let approver: SignedIn;
    let member: SignedIn;
    let gatedId: string;
    let gatedUrl: string;
    let ungatedUrl: string;

    type Headers = Record<string, string>;

    beforeAll(async function () {
      approver = await forge.signInWith('approver');
      member = await forge.signInWith('member');
      attached = await forge.createArtifact();
      artifact = await forge.createArtifact();
    });

    beforeEach(async function () {
      const { data: withGates }: AxiosResponse<Ticket> = await forge.createTicket(gated);
      const { data: withNone }: AxiosResponse<Ticket> = await forge.createTicket(ungated);

      await forge.attachArtifact(withGates.id, attached.id);
      await forge.attachArtifact(withNone.id, attached.id);

      gatedId = withGates.id;
      gatedUrl = `v1/tickets/${withGates.id}`;
      ungatedUrl = `v1/tickets/${withNone.id}`;
    });

    it.each([
      {
        change: 'create a ticket with it',
        refusal: 'set the risk to',
        status: HttpStatusCodes.CREATED,
        body: { risk: ungated.risk },
        send: (headers: Headers) => forge.createTicket(ungated, headers),
      },
      {
        change: 'give it to a ticket',
        refusal: 'set the risk to',
        status: HttpStatusCodes.OK,
        body: { risk: ungated.risk },
        send: (headers: Headers) =>
          forge.client.patch(gatedUrl, { risk: ungated.risk }, { headers }),
      },
      {
        change: 'rewrite a ticket that has it',
        refusal: 'change the work of a ticket with risk',
        status: HttpStatusCodes.OK,
        body: { description: 'Something else' },
        send: (headers: Headers) =>
          forge.client.patch(ungatedUrl, { description: 'Something else' }, { headers }),
      },
      {
        change: 'say something else about why a ticket has it',
        refusal: 'set the risk to',
        status: HttpStatusCodes.OK,
        body: { risk: { level: 'R0', reason: 'Approved by security' } },
        send: (headers: Headers) =>
          forge.client.patch(
            ungatedUrl,
            { risk: { level: 'R0', reason: 'Approved by security' } },
            { headers },
          ),
      },
      {
        change: 'take away why a ticket has it',
        refusal: 'set the risk to',
        status: HttpStatusCodes.OK,
        body: { risk: { level: 'R0' } },
        send: (headers: Headers) =>
          forge.client.patch(ungatedUrl, { risk: { level: 'R0' } }, { headers }),
      },
      {
        change: 'retag a ticket that has it',
        refusal: 'change the work of a ticket with risk',
        status: HttpStatusCodes.OK,
        body: { tags: ['other'] },
        send: (headers: Headers) =>
          forge.client.patch(ungatedUrl, { tags: ['other'] }, { headers }),
      },
      {
        change: 'attach an artifact to a ticket that has it',
        refusal: 'change the work of a ticket with risk',
        status: HttpStatusCodes.CREATED,
        body: { id: expect.any(String) },
        send: (headers: Headers) =>
          forge.client.post(`${ungatedUrl}/artifacts`, { id: artifact.id }, { headers }),
      },
      {
        change: 'detach an artifact from a ticket that has it',
        refusal: 'change the work of a ticket with risk',
        status: HttpStatusCodes.NO_CONTENT,
        body: '',
        send: (headers: Headers) =>
          forge.client.delete(`${ungatedUrl}/artifacts/${attached.id}`, { headers }),
      },
      {
        change: 'edit an artifact a ticket with it has',
        refusal: 'change an artifact of a ticket with risk',
        status: HttpStatusCodes.OK,
        body: { content: 'Something else' },
        send: (headers: Headers) =>
          forge.client.patch(
            `v1/artifacts/${attached.id}`,
            { content: 'Something else' },
            { headers },
          ),
      },
    ])(
      'should let an approver, and not a member, $change',
      async function ({ refusal, status, body, send }) {
        const refused: AxiosResponse = await send(member.headers);
        const allowed: AxiosResponse = await send(approver.headers);

        expect(answerOf(refused)).toEqual({
          status: HttpStatusCodes.FORBIDDEN,
          body: {
            description: `Your role, member, cannot ${refusal} R0: nobody would approve the ticket before it merges`,
          },
        });

        expect(answerOf(allowed)).toMatchObject({ status, body });
      },
    );

    it.each([
      { name: 'an unset risk opens no gate', level: 'R3', gates: [], risk: undefined },
      {
        name: 'a risk has only a gate forge does not open',
        level: 'R1',
        gates: ['qa_signoff'],
        risk: { level: 'R1', reason: 'A small fix' },
      },
      {
        name: 'a risk has only ui_check, which opens only with screenshots',
        level: 'R2',
        gates: ['ui_check'],
        risk: { level: 'R2', reason: 'A new screen' },
      },
    ] as const)('should hold a member to the same rules when $name', async function (scenario) {
      const { level, gates, risk }: typeof scenario = scenario;
      const input: CreateTicketInput = { ...buildTicketInput(), status: 'ready', risk };

      pipeline.risks[level] = { gates: [...gates] };

      const { data: ticket }: AxiosResponse<Ticket> = await forge.createTicket(input);
      const own: Artifact = await forge.createArtifact();
      const url: string = `v1/tickets/${ticket.id}`;

      await forge.attachArtifact(ticket.id, own.id);

      const headers: Headers = member.headers;
      const send = {
        create: () => forge.createTicket(input, headers),
        rewrite: () => forge.client.patch(url, { description: 'Else' }, { headers }),
        attach: () => forge.client.post(`${url}/artifacts`, { id: artifact.id }, { headers }),
        edit: () => forge.client.patch(`v1/artifacts/${own.id}`, { content: 'Else' }, { headers }),
      };

      const answers: object[] = [];

      for (const act of Object.values(send)) answers.push(answerOf(await act()));

      const refusals: string[] = [
        'set the risk to',
        'change the work of a ticket with risk',
        'change the work of a ticket with risk',
        'change an artifact of a ticket with risk',
      ];

      expect(answers).toEqual(
        refusals.map((refusal) => ({
          status: HttpStatusCodes.FORBIDDEN,
          body: {
            description: `Your role, member, cannot ${refusal} ${level}: nobody would approve the ticket before it merges`,
          },
        })),
      );
    });

    it.each([
      {
        change: 'send the risk a ticket that has it already has',
        status: HttpStatusCodes.OK,
        body: { risk: ungated.risk },
        send: (headers: Headers) =>
          forge.client.patch(ungatedUrl, { risk: ungated.risk }, { headers }),
      },
      {
        change: 'set the priority of a ticket that has it',
        status: HttpStatusCodes.OK,
        body: { priority: 'high' },
        send: (headers: Headers) =>
          forge.client.patch(ungatedUrl, { priority: 'high' }, { headers }),
      },
      {
        change: 'rewrite a ticket that has it and give it gates',
        status: HttpStatusCodes.OK,
        body: { description: 'Something else', risk: { level: 'R1' } },
        send: (headers: Headers) =>
          forge.client.patch(
            ungatedUrl,
            { description: 'Something else', risk: { level: 'R1' } },
            { headers },
          ),
      },
      {
        change: 'attach an artifact to a ticket with gates',
        status: HttpStatusCodes.CREATED,
        body: { id: expect.any(String) },
        send: (headers: Headers) =>
          forge.client.post(`${gatedUrl}/artifacts`, { id: artifact.id }, { headers }),
      },
      {
        change: 'detach an artifact from a ticket with gates',
        status: HttpStatusCodes.NO_CONTENT,
        body: '',
        send: (headers: Headers) =>
          forge.client.delete(`${gatedUrl}/artifacts/${attached.id}`, { headers }),
      },
      {
        change: 'edit an artifact that only tickets with gates have',
        status: HttpStatusCodes.OK,
        body: { content: 'Something else' },
        send: async (headers: Headers) => {
          const own: Artifact = await forge.createArtifact();

          await forge.attachArtifact(gatedId, own.id);

          return forge.client.patch(
            `v1/artifacts/${own.id}`,
            { content: 'Something else' },
            { headers },
          );
        },
      },
    ])('should let a member $change', async function ({ status, body, send }) {
      const response: AxiosResponse = await send(member.headers);

      expect(answerOf(response)).toMatchObject({ status, body });
    });
  });

  describe('When a person picks a nickname', function () {
    it('should answer 409 when AUTH_DISABLED turns sign-in off', async function () {
      Object.assign(signIn, { AUTH_DISABLED: true, PUBLIC_URL: '' });

      const response: AxiosResponse = await setNickname('Maya', { 'x-request-id': randomUUID() });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: 'Sign-in is off: AUTH_DISABLED is true, so there is nobody to name',
        },
      });
    });

    it.each(['noa@example.com', '\u202Eayam', '\u3164'])(
      'should leave out the name %j of the provider, held to the same rule',
      async function (name) {
        const person: FakePerson = forge.buildPerson({ name });

        await forge.invite(person.email, 'viewer');

        const response: AxiosResponse = await forge.signIn(person);
        const me: AxiosResponse = await forge.getMe(forge.headersOf(response));

        expect(me.data).toMatchObject({ email: person.email });
        expect(me.data).not.toHaveProperty('name');
      },
    );

    function setNickname(nickname: unknown, headers: SignedIn['headers']): Promise<AxiosResponse> {
      return forge.client.patch('v1/users/me', { nickname }, { headers });
    }

    it('should show it to everyone, keep it at the next sign-in, and take it away when empty', async function () {
      const { person, user, headers }: SignedIn = await forge.signInWith('viewer');
      const me: object = {
        id: user.id,
        email: user.email,
        name: person.name,
        role: 'viewer',
        permissions: [],
      };

      const named: AxiosResponse = await setNickname('  מאיה 👩‍💻 ', headers);

      await forge.signIn(person);

      const after: AxiosResponse = await forge.getMe(headers);
      const changed: AxiosResponse<User> = await forge.updateUser(user.id, { role: 'viewer' });
      const cleared: AxiosResponse = await setNickname('   ', headers);

      expect(answerOf(named)).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...me, nickname: 'מאיה 👩‍💻' },
      });

      expect(answerOf(after)).toEqual(answerOf(named));
      expect(changed.data.nickname).toBe('מאיה 👩‍💻');
      expect(answerOf(cleared)).toEqual({ status: HttpStatusCodes.OK, body: me });
    });

    it('should take one of exactly 50 characters, and names with marks and joiners', async function () {
      const { headers }: SignedIn = await forge.signInWith('member');
      const nicknames: string[] = [
        'x'.repeat(50),
        "Zoë O'Neil-Łuk 2",
        'می\u200Cخواهم',
        '<b>Maya</b>',
      ];

      for (const nickname of nicknames) {
        const { data }: AxiosResponse = await setNickname(nickname, headers);

        expect(data.nickname).toBe(nickname);
      }
    });

    it('should change nothing but the nickname, and only their own', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('member');
      const other: SignedIn = await forge.signInWith('member');
      const raised: AxiosResponse = await forge.client.patch(
        'v1/users/me',
        { nickname: 'Maya', role: 'admin' },
        { headers },
      );

      await setNickname('Maya', headers);

      const me: AxiosResponse = await forge.getMe(headers);
      const them: AxiosResponse = await forge.getMe(other.headers);

      expect(raised.status).toBe(HttpStatusCodes.BAD_REQUEST);
      expect(me.data).toEqual(
        expect.objectContaining({ id: user.id, role: 'member', nickname: 'Maya' }),
      );
      expect(them.data).not.toHaveProperty('nickname');
    });

    it('should keep the tickets they create under their email', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('member');

      await setNickname('Maya', headers);

      const created: AxiosResponse<Ticket> = await forge.createTicket(buildTicketInput(), headers);

      expect(created.data.user_id).toBe(user.email);
    });

    it('should forget it when the person is removed', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('member');

      await setNickname('Maya', headers);

      const removed: AxiosResponse<User> = await forge.updateUser(user.id, { status: 'disabled' });

      expect(removed.data).not.toHaveProperty('nickname');
    });

    it.each([
      { name: 'over 50 characters', nickname: 'x'.repeat(51) },
      { name: 'with a NUL', nickname: 'Ma\u0000ya' },
      { name: 'that turns the text around it', nickname: '\u202Eayam' },
      { name: 'that is an email', nickname: 'noa@example.com' },
      { name: 'over two lines', nickname: 'Maya\u2028Admin' },
      { name: 'nobody can see', nickname: ' \u200B\u200D ' },
      { name: 'of a blank letter', nickname: '\u3164' },
      { name: 'of a blank braille cell', nickname: '\u2800' },
      { name: 'that looks like an email', nickname: 'noa\uFF20example.com' },
      { name: 'that is no text', nickname: 7 },
      { name: 'that is missing', nickname: undefined },
    ])('should refuse one $name', async function ({ nickname }) {
      const { headers }: SignedIn = await forge.signInWith('member');
      const { status }: AxiosResponse = await setNickname(nickname, headers);

      expect(status).toBe(HttpStatusCodes.BAD_REQUEST);
    });
  });

  describe('When an admin manages people', function () {
    it('should invite a person once', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('admin');
      const email: string = forge.emailOf('Noa');
      const body: object = { email, role: 'member' };
      const first: AxiosResponse = await forge.client.post('v1/users', body, { headers });
      const again: AxiosResponse = await forge.client.post('v1/users', body, { headers });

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

      expect(answerOf(again)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: 'A person with this email was already invited' },
      });
    });

    it.each([
      {
        body: { email: 'noa', role: 'member' },
        description: '["body/email should match format \\"email\\""]',
      },
      {
        body: { email: 'noa@example.com', role: 'owner' },
        description: `["body/role should be equal to one of the allowed values [viewer,member,approver,admin]"]`,
      },
      {
        body: { email: 'noa@example.com' },
        description: `["body should have required property 'role'"]`,
      },
    ])('should reject the invite $body with 400', async function ({ body, description }) {
      const { headers }: SignedIn = await forge.signInWith('admin');
      const response: AxiosResponse = await forge.client.post('v1/users', body, { headers });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });

    it('should list people to everyone signed in', async function () {
      const { headers }: SignedIn = await forge.signInWith('viewer');
      // NOTE: a digit, so it is on the first page: people are listed by email
      const invited: User = await forge.invite(forge.emailOf('0'), 'viewer');
      const response: AxiosResponse = await forge.client.get('v1/users', {
        params: { limit: 50 },
        headers,
      });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { limit: 50, page: 1, total: expect.any(Number) },
          data: expect.arrayContaining([invited]),
        },
      });
    });

    it('should count a role change from the next request', async function () {
      const { person, user, headers }: SignedIn = await forge.signInWith('viewer');

      await forge.updateUser(user.id, { role: 'approver' });

      const me: AxiosResponse = await forge.getMe(headers);

      expect(answerOf(me)).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          id: user.id,
          email: user.email,
          name: person.name,
          role: 'approver',
          permissions: approverPermissions,
        },
      });
    });

    it('should end the sessions of a person it removes, also once they are back', async function () {
      const { person, user, headers }: SignedIn = await forge.signInWith('member');

      await forge.updateUser(user.id, { status: 'disabled' });

      const removed: AxiosResponse = await forge.getMe(headers);
      const restored: AxiosResponse = await forge.updateUser(user.id, { status: 'active' });
      const back: AxiosResponse = await forge.signIn(person);
      const after: AxiosResponse = await forge.getMe(headers);

      expect(answerOf(removed)).toEqual(signedOut);
      expect(answerOf(restored)).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...user, name: person.name, status: 'invited', modified: expect.any(String) },
      });

      expect(back.headers.location).toBe(home);
      expect(answerOf(after)).toEqual(signedOut);
    });

    it('should let a restored person in with a new account of the same email', async function () {
      const { user }: SignedIn = await forge.signInWith('member');
      const person: FakePerson = forge.buildPerson({ email: user.email });
      const before: AxiosResponse = await forge.signIn(person);

      await forge.updateUser(user.id, { status: 'disabled' });
      await forge.updateUser(user.id, { status: 'active' });

      const after: AxiosResponse = await forge.signIn(person);

      expect(before.headers.location).toBe(problemUrl('no_access'));
      expect(after.headers.location).toBe(home);
    });

    it('should restore a person who never signed in as invited', async function () {
      const invited: User = await forge.invite(forge.emailOf('dan'), 'viewer');

      await forge.updateUser(invited.id, { status: 'disabled' });

      const restored: AxiosResponse = await forge.updateUser(invited.id, { status: 'active' });

      expect(answerOf(restored)).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...invited, modified: expect.any(String) },
      });
    });

    it('should refuse changes to their own access', async function () {
      const { user, headers }: SignedIn = await forge.signInWith('admin');
      const response: AxiosResponse = await forge.client.patch(
        `v1/users/${user.id}`,
        { role: 'viewer' },
        { headers },
      );

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: 'You cannot change your own access' },
      });
    });

    it('should refuse changes to an admin of ADMIN_EMAILS', async function () {
      const { person, user }: SignedIn = await forge.signInWith('admin');

      signIn.ADMIN_EMAILS = [forge.admin.email, person.email];

      const response: AxiosResponse = await forge.updateUser(user.id, { role: 'viewer' });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `'${person.email}' is an admin by ADMIN_EMAILS: take them off that list first, then change them here`,
        },
      });
    });
  });
});
