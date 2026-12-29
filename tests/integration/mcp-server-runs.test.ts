import { buildSignInServices, signInSettings, SignInServices } from '../utils/sign-in-app';
import { StationRequested, Ticket } from '../../src/servers/tickets/tickets.types';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { RunMcpServers } from '../../src/servers/mcp-servers/mcp-servers.types';
import { requestRun, RunSource, latestOf, textsOf } from '../utils/sign-in-app';
import { buildMcpToken, buildPipeline, ORGANIZATION } from '../utils/builders';
import { McpServer } from '../../src/servers/mcp-servers/mcp-servers.types';
import type * as Constants from '../../src/helpers/constants';
import { SignInForge, SignedIn } from '../utils/sign-in';
import Koa, { Middleware, Context, Next } from 'koa';
import HttpStatusCodes from 'http-status-codes';
import { OidcFake } from '../utils/oidc';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import type * as Pino from 'pino';
import { Logger } from 'pino';
import DB from '../utils/db';
import { vi } from 'vitest';
import { Pool } from 'pg';

const signIn: Record<string, unknown> = vi.hoisted(() => ({}));
// NOTE: every line forge logs, written as its own logger writes it
const logged: string[] = vi.hoisted(() => []);

// NOTE: the running app has sign-in off and no key (.env); these tests serve their own with both
vi.mock('../../src/helpers/env', async (importOriginal) => {
  const { env: loaded }: { env: object } = await importOriginal();
  const env: object = Object.assign(signIn, loaded, { AUTH_DISABLED: false });

  return { env };
});

vi.mock('../../src/helpers/logger', async () => {
  const { Logs }: typeof Constants = await vi.importActual('../../src/helpers/constants');
  const { pino }: typeof Pino = await vi.importActual('pino');
  const logger: Logger = pino(
    { redact: { paths: Logs.REDACT_PATHS, censor: Logs.CENSOR } },
    { write: (line: string): void => void logged.push(line) },
  );

  return { logger };
});

// NOTE: it looks for the package.json of the program that loaded it, which vitest has not
vi.mock('prometheus-api-metrics', () => ({
  koaMiddleware: (): Middleware => (_ctx: Context, next: Next) => next(),
}));

describe('The MCP servers of a run', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const pod: Record<string, string> = { 'x-request-id': randomUUID() };
  const key: string = 'a1'.repeat(32);
  const otherKey: string = 'b2'.repeat(32);
  const acme: string = 'acme';
  const codePattern: RegExp = /^[0-9a-f]{64}$/;
  const unreadable: string = 'Forge cannot read its token: an admin has to save it again';
  const nothing: Answer = { status: HttpStatusCodes.OK, body: { servers: [], unavailable: [] } };
  const refused: Answer = {
    status: HttpStatusCodes.FORBIDDEN,
    body: { description: 'This code does not open this run' },
  };

  let source: RunSource;
  let person: SignedIn;

  interface Answer {
    status: number;
    body: unknown;
  }

  function givenOf(servers: RunMcpServers['servers']): Answer {
    const answer: Answer = { status: HttpStatusCodes.OK, body: { servers, unavailable: [] } };

    return answer;
  }

  // NOTE: what the pod gets of a server of createServer
  function bearerServer(name: string, token: string): RunMcpServers['servers'][number] {
    const server: RunMcpServers['servers'][number] = {
      name,
      url: 'https://mcp.acme.example/mcp',
      header: 'Authorization',
      prefix: 'Bearer ',
      token,
    };

    return server;
  }

  // NOTE: as the agent pod does, with the code of its message
  async function askServers({ ticket_id, run_id, mcp_code }: StationRequested): Promise<Answer> {
    const { status, data: body }: AxiosResponse = await forge.client.get(
      `v1/tickets/${ticket_id}/runs/${run_id}/mcp-servers`,
      { headers: { ...pod, ...(mcp_code && { 'x-mcp-code': mcp_code }) } },
    );

    const answer: Answer = { status, body };

    return answer;
  }

  async function report({ ticket_id, run_id }: StationRequested, body: object): Promise<void> {
    const { status }: AxiosResponse = await forge.client.patch(
      `v1/tickets/${ticket_id}/runs/${run_id}`,
      body,
      { headers: pod },
    );

    expect(status).toBe(HttpStatusCodes.OK);
  }

  async function latestRun({ ticket_id }: StationRequested): Promise<StationRequested> {
    const { data: ticket }: AxiosResponse<Ticket> = await forge.client.get(
      `v1/tickets/${ticket_id}`,
      { headers: person.headers },
    );

    const message: StationRequested = latestOf(source, ticket);

    return message;
  }

  beforeAll(async function () {
    Object.assign(signIn, await signInSettings(provider, forge), { AI_CREDENTIALS_KEY: key });

    const organizations: string[] = [ORGANIZATION, acme];
    const pipeline: Pipeline = buildPipeline();

    // NOTE: a plan pays only for a Claude model, and a run paid by one has a run_code too
    pipeline.stations[0].work.model = 'claude-opus-5-5';

    const services: SignInServices = await buildSignInServices(pool, pipeline, organizations);

    const app: Koa = services.app;

    await forge.start(app);

    person = await forge.signInWith('approver');
    source = { forge, person, producer: services.producer };
  });

  beforeEach(function () {
    signIn.AI_CREDENTIALS_KEY = key;
  });

  afterEach(async function () {
    signIn.AI_CREDENTIALS_KEY = key;
    await forge.deleteMcpServers();
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  describe('When a run is requested', function () {
    it('should send a code of its own, also while there is no server and no AI plan', async function () {
      const message: StationRequested = await requestRun(source);

      expect(message).toEqual({
        run_id: expect.any(String),
        ticket_id: expect.any(String),
        ticket_key: expect.any(String),
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: ['grey-mother/forge'],
        organization: ORGANIZATION,
        mcp_code: expect.stringMatching(codePattern),
      });
    });

    it('should send no code without a key, and request the run as always', async function () {
      signIn.AI_CREDENTIALS_KEY = undefined;

      const message: StationRequested = await requestRun(source);

      expect(message).toEqual({
        run_id: expect.any(String),
        ticket_id: expect.any(String),
        ticket_key: expect.any(String),
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: ['grey-mother/forge'],
        organization: ORGANIZATION,
      });
    });
  });

  describe('When a pod asks for them', function () {
    it("should give each run its own organization's servers, and nothing of another's", async function () {
      const mine: string = buildMcpToken();
      const theirs: string = buildMcpToken();
      const shared: string = buildMcpToken();
      const unused: string = buildMcpToken();

      await forge.addMcpServer({ name: 'a-mine', token: mine, organizations: ['Grey-Mother'] });
      await forge.addMcpServer({ name: 'b-theirs', token: theirs, organizations: [acme] });
      await forge.addMcpServer({
        name: 'c-shared',
        token: shared,
        all_organizations: true,
        organizations: [acme],
      });

      await forge.addMcpServer({
        name: 'd-off',
        token: unused,
        all_organizations: true,
        enabled: false,
      });

      const myRun: StationRequested = await requestRun(source);
      const theirRun: StationRequested = await requestRun(source, acme);
      const myAnswer: Answer = await askServers(myRun);
      const theirAnswer: Answer = await askServers(theirRun);
      const myText: string = JSON.stringify(myAnswer);
      const theirText: string = JSON.stringify(theirAnswer);

      expect(myAnswer).toEqual(
        givenOf([bearerServer('a-mine', mine), bearerServer('c-shared', shared)]),
      );

      expect(theirAnswer).toEqual(
        givenOf([bearerServer('b-theirs', theirs), bearerServer('c-shared', shared)]),
      );

      expect(myText).not.toContain('b-theirs');
      expect(myText).not.toContain(theirs);
      expect(theirText).not.toContain('a-mine');
      expect(theirText).not.toContain(mine);
    });

    it('should give a server only to the runs of its stations', async function () {
      const token: string = buildMcpToken();

      await forge.addMcpServer({ name: 'builds', token, stations: ['build'] });

      const planRun: StationRequested = await requestRun(source);
      const planAnswer: Answer = await askServers(planRun);

      // NOTE: on R1 no gate follows the plan, so the build is requested at once
      await report(planRun, { status: 'succeeded' });

      const buildRun: StationRequested = await latestRun(planRun);
      const buildAnswer: Answer = await askServers(buildRun);

      expect([planRun.station, buildRun.station]).toEqual(['plan', 'build']);
      expect(planAnswer).toEqual(nothing);
      expect(buildAnswer).toEqual(givenOf([bearerServer('builds', token)]));
    });

    it('should name the header and the prefix of each token', async function () {
      const first: string = buildMcpToken();
      const second: string = buildMcpToken();

      await forge.addMcpServer({
        name: 'a-header',
        token: first,
        auth_type: 'header',
        auth_header: 'X-Api-Key',
      });

      // NOTE: typed with the scheme by mistake, which the pod must not send twice
      await forge.addMcpServer({ name: 'b-bearer', token: `Bearer ${second}` });

      const run: StationRequested = await requestRun(source);
      const answer: Answer = await askServers(run);

      expect(answer).toEqual(
        givenOf([
          {
            name: 'a-header',
            url: 'https://mcp.acme.example/mcp',
            header: 'X-Api-Key',
            prefix: '',
            token: first,
          },
          bearerServer('b-bearer', second),
        ]),
      );
    });

    it('should answer two empty lists when no server matches', async function () {
      await forge.addMcpServer({ organizations: [] });

      const run: StationRequested = await requestRun(source);
      const answer: Answer = await askServers(run);

      expect(answer).toEqual(nothing);
    });

    it('should name the servers whose token it cannot read, and give the others', async function () {
      const token: string = buildMcpToken();
      const good: McpServer = await forge.addMcpServer({ name: 'a-good', token });
      const copied: McpServer = await forge.addMcpServer({ name: 'b-copied' });
      const secret: string = await DB.getMcpSecret(good.id);

      await DB.putMcpSecret(copied.id, secret);

      signIn.AI_CREDENTIALS_KEY = otherKey;

      await forge.addMcpServer({ name: 'c-other-key' });

      signIn.AI_CREDENTIALS_KEY = key;

      const run: StationRequested = await requestRun(source);
      const answer: Answer = await askServers(run);

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          servers: [bearerServer('a-good', token)],
          unavailable: [
            { name: 'b-copied', reason: unreadable },
            { name: 'c-other-key', reason: unreadable },
          ],
        },
      });
    });

    it('should answer again until the run starts', async function () {
      const token: string = buildMcpToken();

      await forge.addMcpServer({ name: 'docs', token });

      const run: StationRequested = await requestRun(source);
      const first: Answer = await askServers(run);
      const second: Answer = await askServers(run);

      await report(run, { status: 'running' });

      const late: Answer = await askServers(run);
      const given: Answer = givenOf([bearerServer('docs', token)]);

      expect([first, second]).toEqual([given, given]);
      expect(late).toEqual({
        status: HttpStatusCodes.FORBIDDEN,
        body: { description: `Run '${run.run_id}' is no longer requested` },
      });
    });

    it('should give a change to the next run, whose code is another', async function () {
      const token: string = buildMcpToken();
      const { id }: McpServer = await forge.addMcpServer({ name: 'docs', token });
      const first: StationRequested = await requestRun(source);
      const before: Answer = await askServers(first);
      const changed: string = buildMcpToken();

      await forge.updateMcpServer(id, { name: 'renamed', token: changed });
      await report(first, { status: 'failed', error: 'clone failed' });

      const retry: StationRequested = await latestRun(first);
      const after: Answer = await askServers(retry);
      const withOldCode: Answer = await askServers({ ...retry, mcp_code: first.mcp_code });

      expect(retry.attempt).toBe(2);
      expect(before).toEqual(givenOf([bearerServer('docs', token)]));
      expect(after).toEqual(givenOf([bearerServer('renamed', changed)]));
      expect(withOldCode).toEqual(refused);
    });
  });

  describe('When the code or the run is wrong', function () {
    let run: StationRequested;

    beforeEach(async function () {
      await forge.addMcpServer({ name: 'docs' });

      run = await requestRun(source);
    });

    it("should refuse a made-up code and another run's", async function () {
      const other: StationRequested = await requestRun(source);
      const madeUp: Answer = await askServers({ ...run, mcp_code: 'f'.repeat(64) });
      const others: Answer = await askServers({ ...run, mcp_code: other.mcp_code });

      expect([madeUp, others]).toEqual([refused, refused]);
    });

    it("should refuse the run's code for the AI plan", async function () {
      const planPerson: SignedIn = await forge.signInWithPlan();
      const ticket: Ticket = await forge.createTicketOf(planPerson);
      const message: StationRequested = latestOf(source, ticket);
      const answer: Answer = await askServers({ ...message, mcp_code: message.run_code });

      expect(message.run_code).toEqual(expect.stringMatching(codePattern));
      expect(message.run_code).not.toBe(message.mcp_code);
      expect(answer).toEqual(refused);
    });

    it.each([
      { name: 'was changed', changed: otherKey },
      { name: 'was taken away', changed: undefined },
    ])('should refuse the code once the key $name', async function ({ changed }) {
      signIn.AI_CREDENTIALS_KEY = changed;

      const answer: Answer = await askServers(run);

      expect(answer).toEqual(refused);
    });

    it.each([
      {
        name: 'no code',
        code: undefined,
        description: '["headers should have required property \'x-mcp-code\'"]',
      },
      {
        name: 'a code that is not hex',
        code: 'z'.repeat(64),
        description: '["headers/x-mcp-code should match pattern \\"^[0-9a-f]{64}$\\""]',
      },
      {
        name: 'a short code',
        code: 'a'.repeat(63),
        description: '["headers/x-mcp-code should match pattern \\"^[0-9a-f]{64}$\\""]',
      },
    ])('should answer 400 to $name', async function ({ code, description }) {
      const answer: Answer = await askServers({ ...run, mcp_code: code });

      expect(answer).toEqual({ status: HttpStatusCodes.BAD_REQUEST, body: { description } });
    });

    it('should not find the run through another ticket, or an unknown one', async function () {
      const other: StationRequested = await requestRun(source);
      const id: string = randomUUID();
      const throughOther: Answer = await askServers({ ...run, ticket_id: other.ticket_id });
      const throughUnknown: Answer = await askServers({ ...run, ticket_id: id });

      expect([throughOther, throughUnknown]).toEqual([
        {
          status: HttpStatusCodes.NOT_FOUND,
          body: { description: `Run '${run.run_id}' does not exist` },
        },
        {
          status: HttpStatusCodes.NOT_FOUND,
          body: { description: `Ticket '${id}' does not exist` },
        },
      ]);
    });

    it('should not find the run of a cancelled ticket', async function () {
      const { ticket_id: id }: StationRequested = run;

      await forge.client.patch(
        `v1/tickets/${id}`,
        { status: 'cancelled' },
        { headers: person.headers },
      );

      const answer: Answer = await askServers(run);

      expect(answer).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${id}' was cancelled` },
      });
    });

    it('should not find the run of a done ticket', async function () {
      const { ticket_id: id }: StationRequested = run;

      await DB.finishTicket(id);

      const answer: Answer = await askServers(run);

      expect(answer).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${id}' is done` },
      });
    });
  });

  it('should keep every token out of instructions, messages and logs, and every code out of logs', async function () {
    const token: string = buildMcpToken();
    const address: string = `https://${randomUUID()}.example.com`;
    const header: string = `X-${randomUUID()}`;
    const { id, name }: McpServer = await forge.addMcpServer({
      name: 'kept-secret',
      url: address,
      auth_type: 'header',
      auth_header: header,
      token,
    });

    const run: StationRequested = await requestRun(source);
    const { ticket_id, run_id, mcp_code }: StationRequested = run;
    const { data: instructions }: AxiosResponse = await forge.client.get(
      `v1/tickets/${ticket_id}/runs/${run_id}/instructions`,
      { headers: pod },
    );

    const wrongCode: string = `${mcp_code}0`;
    // NOTE: a Buffer, as axios would turn a text that is not JSON into a JSON string
    const malformed: Buffer = Buffer.from(`{"token":${token}}`);
    const admin: SignedIn = await forge.signInWith('admin');

    await askServers(run);
    await askServers({ ...run, mcp_code: wrongCode });
    await askServers({ ...run, ticket_id: randomUUID() });
    await forge.updateMcpServer(id, { token });
    await forge.updateMcpServer(id, { token: `${token}\n` });
    await forge.updateMcpServer(id, { token: token.padEnd(4_104, 'a') });
    await forge.client.post('v1/mcp-servers', malformed, {
      headers: { ...admin.headers, 'content-type': 'application/json' },
    });

    signIn.AI_CREDENTIALS_KEY = otherKey;

    await forge.client.get('v1/mcp-servers', { headers: admin.headers });

    const log: string = logged.join('');
    const sent: string = textsOf(source, ticket_id).join('');

    expect(JSON.stringify(instructions)).not.toContain(token);
    expect(sent).toContain(mcp_code);
    expect(sent).not.toContain(token);
    expect(log).toContain(run_id);
    expect(log).toContain(name);
    expect(log).not.toContain(token);
    expect(log).not.toContain(mcp_code);
    expect(log).not.toContain(address);
    expect(log).not.toContain(header);
  });
});
