import { buildSignInServices, signInSettings, SignInServices } from '../utils/sign-in-app';
import { ControllerRuns, StationRequested } from '../../src/servers/tickets/tickets.types';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { Ticket } from '../../src/servers/tickets/tickets.types';
import { buildPipeline, ORGANIZATION } from '../utils/builders';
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

const settings: Record<string, unknown> = vi.hoisted(() => ({}));
// NOTE: every line forge logs, written as its own logger writes it
const logged: string[] = vi.hoisted(() => []);

// NOTE: the running app reads its runs from Kafka (.env); these tests serve their own, which is polled
vi.mock('../../src/helpers/env', async (importOriginal) => {
  const { env: loaded }: { env: object } = await importOriginal();
  const env: object = Object.assign(settings, loaded, { AUTH_DISABLED: false });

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

describe('The runs the controller asks for', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const pipeline: Pipeline = pipelineOn('claude-opus-5-5');
  const url: string = 'v1/controller/runs';
  const code: RegExp = /^[0-9a-f]{64}$/;
  // NOTE: under the timeout of the running app, which sweeps the same database
  const overdue: number = 300_000;
  let token: string;
  let controller: Record<string, string>;
  let producer: SignInServices['producer'];
  let ticketsService: TicketsService;
  let person: SignedIn;

  interface Answer {
    status: number;
    body: unknown;
  }

  // NOTE: a model a Claude plan covers, so the run of someone with a plan is on it
  function pipelineOn(model: string): Pipeline {
    const built: Pipeline = buildPipeline();
    const stations: Pipeline['stations'] = built.stations.map((station) => ({
      ...station,
      work: { ...station.work, model },
    }));

    const changed: Pipeline = { ...built, stations };

    return changed;
  }

  async function ask(params: object, headers: Record<string, string>): Promise<Answer> {
    const { status, data: body }: AxiosResponse = await forge.client.get(url, { params, headers });
    const answer: Answer = { status, body };

    return answer;
  }

  async function read(running?: string): Promise<ControllerRuns> {
    const { status, data }: AxiosResponse<ControllerRuns> = await forge.client.get(url, {
      params: { running },
      headers: controller,
    });

    expect(status).toBe(HttpStatusCodes.OK);

    return data;
  }

  // NOTE: only those of `tickets`, as other tests request runs in the same database
  async function requestedOf(...tickets: Ticket[]): Promise<StationRequested[]> {
    const ids: string[] = tickets.map(({ id }) => id);
    const { requested }: ControllerRuns = await read();
    const own: StationRequested[] = requested.filter(({ ticket_id }) => ids.includes(ticket_id));

    return own;
  }

  async function report({ id, runs }: Ticket, status: string): Promise<void> {
    const response: AxiosResponse = await forge.client.patch(
      `v1/tickets/${id}/runs/${runs[0].id}`,
      { status },
      { headers: { 'x-request-id': randomUUID() } },
    );

    expect(response.status).toBe(HttpStatusCodes.OK);
  }

  async function buildApp(): Promise<Koa> {
    const services: SignInServices = await buildSignInServices(pool, pipeline);

    ({ producer, ticketsService } = services);

    return services.app;
  }

  beforeAll(async function () {
    token = `controller-${randomUUID()}`;
    controller = { authorization: `Bearer ${token}` };

    Object.assign(settings, await signInSettings(provider, forge), {
      RUN_QUEUE: 'poll',
      CONTROLLER_TOKEN: token,
    });

    const app: Koa = await buildApp();

    await forge.start(app);
  });

  beforeEach(async function () {
    Object.assign(settings, {
      RUN_QUEUE: 'poll',
      AI_CREDENTIALS_KEY: 'a1'.repeat(32),
      BUDGET_TICKET_CAP_USD: 1_000,
      BUDGET_MONTHLY_USD: undefined,
      RUN_REQUESTED_TIMEOUT: 900_000,
    });

    person = await forge.signInWith('approver');
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  describe('When the token is checked', function () {
    const refused: Answer = {
      status: HttpStatusCodes.UNAUTHORIZED,
      body: { description: 'The controller token is missing or does not match' },
    };

    // NOTE: a wrong token as long as the right one, so only its value differs
    it.each<{ name: string; toHeaders: () => Record<string, string> }>([
      { name: 'no token', toHeaders: () => ({}) },
      {
        name: 'a wrong token',
        toHeaders: () => ({ authorization: `Bearer controller-${randomUUID()}` }),
      },
      { name: 'a longer token', toHeaders: () => ({ authorization: `Bearer ${token}1` }) },
      { name: 'an empty token', toHeaders: () => ({ authorization: 'Bearer ' }) },
      { name: 'another scheme', toHeaders: () => ({ authorization: `Basic ${token}` }) },
      { name: 'no scheme', toHeaders: () => ({ authorization: token }) },
    ])('should refuse $name, also with a query it would not take', async function ({ toHeaders }) {
      const headers: Record<string, string> = toHeaders();
      const answer: Answer = await ask({}, headers);
      const malformed: Answer = await ask({ running: 'not-a-uuid' }, headers);

      expect([answer, malformed]).toEqual([refused, refused]);
    });

    it('should refuse the session of an admin', async function () {
      const admin: SignedIn = await forge.signInWith('admin');
      const answer: Answer = await ask({}, admin.headers);

      expect(answer).toEqual(refused);
    });

    it('should take the right token without a session or an X-Request-Id', async function () {
      const answer: Answer = await ask({}, controller);

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: { requested: expect.any(Array), ended: [] },
      });
    });
  });

  describe('When a run waits for its agent', function () {
    function messageOf(ticket: Ticket, codes: object): object {
      const message: object = {
        run_id: ticket.runs[0].id,
        ticket_id: ticket.id,
        ticket_key: ticket.key,
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: ticket.repositories,
        organization: ORGANIZATION,
        ...codes,
      };

      return message;
    }

    it('should list it as its Kafka message would be, and send nothing to Kafka', async function () {
      const ticket: Ticket = await forge.createTicketOf(person);
      const requested: StationRequested[] = await requestedOf(ticket);

      expect(requested).toEqual([messageOf(ticket, { mcp_code: expect.stringMatching(code) })]);
      expect(producer.send).not.toHaveBeenCalled();
    });

    it('should give a run on a plan the code that opens its token', async function () {
      const planned: SignedIn = await forge.signInWithPlan();
      const ticket: Ticket = await forge.createTicketOf(planned);
      const requested: StationRequested[] = await requestedOf(ticket);
      const [{ run_id, run_code }]: StationRequested[] = requested;
      const { status, data: body }: AxiosResponse = await forge.client.get(
        `v1/tickets/${ticket.id}/runs/${run_id}/ai-credentials/claude`,
        { headers: { 'x-request-id': randomUUID(), 'x-run-code': String(run_code) } },
      );

      expect(requested).toEqual([
        messageOf(ticket, {
          run_code: expect.stringMatching(code),
          mcp_code: expect.stringMatching(code),
        }),
      ]);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { provider: 'claude', token: expect.any(String) },
      });
    });

    it('should give no code while there is no key', async function () {
      settings.AI_CREDENTIALS_KEY = undefined;

      const ticket: Ticket = await forge.createTicketOf(person);
      const requested: StationRequested[] = await requestedOf(ticket);

      expect(requested).toEqual([messageOf(ticket, {})]);
    });

    it('should leave out only the run whose code cannot be made', async function () {
      const planned: SignedIn = await forge.signInWithPlan();
      const blocked: Ticket = await forge.createTicketOf(planned);

      settings.AI_CREDENTIALS_KEY = undefined;

      const ticket: Ticket = await forge.createTicketOf(person);
      const requested: StationRequested[] = await requestedOf(blocked, ticket);

      expect(requested).toEqual([messageOf(ticket, {})]);
    });

    it('should list the oldest first, and the same again when asked again', async function () {
      const newer: Ticket = await forge.createTicketOf(person);
      const older: Ticket = await forge.createTicketOf(person);

      // NOTE: no API ages a run
      await DB.backdateRun(older.runs[0].id, 60_000);

      const first: StationRequested[] = await requestedOf(newer, older);
      const second: StationRequested[] = await requestedOf(newer, older);

      expect(first.map(({ ticket_id }) => ticket_id)).toEqual([older.id, newer.id]);
      expect(second).toEqual(first);
    });

    it('should not list a run that started', async function () {
      const ticket: Ticket = await forge.createTicketOf(person);

      await report(ticket, 'running');

      const requested: StationRequested[] = await requestedOf(ticket);

      expect(requested).toEqual([]);
    });

    it('should still list it after a restart', async function () {
      const ticket: Ticket = await forge.createTicketOf(person);
      const before: StationRequested[] = await requestedOf(ticket);
      const app: Koa = await buildApp();

      await forge.restart(app);

      const after: StationRequested[] = await requestedOf(ticket);

      expect(before).toHaveLength(1);
      expect(after).toEqual(before);
    });
  });

  describe('When the controller names the runs it has', function () {
    it('should answer which ended, also one forge does not know', async function () {
      const requested: Ticket = await forge.createTicketOf(person);
      const running: Ticket = await forge.createTicketOf(person);
      const finished: Ticket = await forge.createTicketOf(person);
      const cancelled: Ticket = await forge.createTicketOf(person);
      const deleted: Ticket = await forge.createTicketOf(person);
      const unknown: string = randomUUID();
      const { headers }: SignedIn = await forge.signInWith('admin');

      await report(running, 'running');
      await report(finished, 'succeeded');
      await forge.client.patch(`v1/tickets/${cancelled.id}`, { status: 'cancelled' }, { headers });

      await forge.client.delete(`v1/tickets/${deleted.id}`, { headers });

      const over: string[] = [finished, cancelled, deleted].map(({ runs }) => runs[0].id);
      const open: string[] = [requested, running].map(({ runs }) => runs[0].id);
      const { ended }: ControllerRuns = await read([...open, ...over, unknown].join());

      expect(ended).toEqual([...over, unknown]);
    });

    it('should answer that a run which timed out ended, and list its retry', async function () {
      const planned: SignedIn = await forge.signInWithPlan();
      const ticket: Ticket = await forge.createTicketOf(planned);
      const [{ id }]: Ticket['runs'] = ticket.runs;

      // NOTE: no API ages a run or starts the sweep
      await DB.backdateRun(id, overdue);
      // NOTE: the budget holds LiteLLM runs, so the sweep never touches a run of another test file
      Object.assign(settings, {
        BUDGET_MONTHLY_USD: 0,
        RUN_REQUESTED_TIMEOUT: overdue - 60_000,
      });

      await ticketsService.sweep();

      const { ended }: ControllerRuns = await read(id);
      const [retry]: StationRequested[] = await requestedOf(ticket);

      expect(ended).toEqual([id]);
      expect(retry).toMatchObject({ ticket_id: ticket.id, attempt: 2 });
    });

    it('should answer that none ended when it names none', async function () {
      const { ended }: ControllerRuns = await read('');

      expect(ended).toEqual([]);
    });

    it.each([
      { name: 'a text', running: 'not-a-uuid' },
      { name: 'an id and a text', running: `${randomUUID()},not-a-uuid` },
      { name: 'a comma after the last id', running: `${randomUUID()},` },
    ])('should answer 400 to $name', async function ({ running }) {
      const id: string = '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}';
      const description: string = JSON.stringify([
        `query/running should match pattern "^(${id}(,${id})*)?$"`,
      ]);

      const answer: Answer = await ask({ running }, controller);

      expect(answer).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });
  });

  it('should never log the controller token or a code', async function () {
    const planned: SignedIn = await forge.signInWithPlan();
    const ticket: Ticket = await forge.createTicketOf(planned);
    const [{ run_id, run_code, mcp_code }]: StationRequested[] = await requestedOf(ticket);
    const log: string = logged.join('');

    expect(run_code).toEqual(expect.any(String));
    expect(mcp_code).toEqual(expect.any(String));
    expect(log).toContain(run_id);
    expect(log).toContain(url);
    expect(log).not.toContain(token);
    expect(log).not.toContain(run_code);
    expect(log).not.toContain(mcp_code);
  });

  it('should not be there with RUN_QUEUE=kafka', async function () {
    settings.RUN_QUEUE = 'kafka';

    const app: Koa = await buildApp();

    await forge.restart(app);

    const withToken: Answer = await ask({}, controller);
    const signedIn: Answer = await ask({}, person.headers);

    expect(withToken).toEqual({
      status: HttpStatusCodes.UNAUTHORIZED,
      body: { description: 'Sign in first' },
    });

    expect(signedIn).toEqual({
      status: HttpStatusCodes.NOT_FOUND,
      body: { description: `The requested endpoint 'GET /${url}' does not exist` },
    });
  });
});
