import { AiCredential, AiProblem } from '../../src/servers/ai-credentials/ai-credentials.types';
import { buildPipeline, buildAiToken, buildTicketInput, ORGANIZATION } from '../utils/builders';
import { buildSignInServices, signInSettings, SignInServices } from '../utils/sign-in-app';
import { AiCredentialList } from '../../src/servers/ai-credentials/ai-credentials.types';
import { StationRequested, RunSummary } from '../../src/servers/tickets/tickets.types';
import { FallbackReason } from '../../src/servers/ai-credentials/ai-credentials.types';
import { RunResource, Ticket } from '../../src/servers/tickets/tickets.types';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { Budget } from '../../src/servers/budget/budget.types';
import type * as Constants from '../../src/helpers/constants';
import { SignInForge, SignedIn } from '../utils/sign-in';
import { LocalUser } from '../../src/helpers/constants';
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

describe('Runs on an AI plan', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const cap: number = 1_000;
  const pod: Record<string, string> = { 'x-request-id': randomUUID() };
  let producer: SignInServices['producer'];
  let ticketsService: TicketsService;
  // NOTE: the one the app loaded; beforeEach puts its models back
  const pipeline: Pipeline = pipelineOn('claude-opus-5-5');

  interface Answer {
    status: number;
    body: unknown;
  }

  function pipelineOn(model?: string): Pipeline {
    const pipeline: Pipeline = buildPipeline();
    const stations: Pipeline['stations'] = pipeline.stations.map((station) => ({
      ...station,
      work: { ...station.work, ...(model && { model }) },
    }));

    const changed: Pipeline = { ...pipeline, stations };

    return changed;
  }

  // NOTE: the station.requested messages forge sent for a ticket, in order
  function messagesOf(ticketId: string): StationRequested[] {
    const messages: StationRequested[] = producer.send.mock.calls
      .flatMap(([{ messages: sent }]) => sent)
      .map(({ value }) => JSON.parse(String(value)))
      .filter(({ ticket_id }) => ticket_id === ticketId);

    return messages;
  }

  async function updateTicket(
    { id }: Ticket,
    change: object,
    { headers }: SignedIn,
  ): Promise<Ticket> {
    const { data }: AxiosResponse<Ticket> = await forge.client.patch(`v1/tickets/${id}`, change, {
      headers,
    });

    return data;
  }

  // NOTE: as a save that lands next to the removal leaves it, which no API call can time
  async function removeKeepingPlan({ user }: SignedIn): Promise<void> {
    const secret: string = await DB.getAiSecret(user.id);

    await forge.updateUser(user.id, { status: 'disabled' });
    await DB.putAiSecret(user.id, secret);
  }

  // NOTE: as the agent pod does, with the code of its message
  async function askToken({ ticket_id, run_id, run_code }: StationRequested): Promise<Answer> {
    const { status, data: body }: AxiosResponse = await forge.client.get(
      `v1/tickets/${ticket_id}/runs/${run_id}/ai-credentials/claude`,
      { headers: { ...pod, ...(run_code && { 'x-run-code': run_code }) } },
    );

    const answer: Answer = { status, body };

    return answer;
  }

  async function report(
    { ticket_id, run_id }: Pick<StationRequested, 'ticket_id' | 'run_id'>,
    body: object,
  ): Promise<RunResource> {
    const { status, data: run }: AxiosResponse<RunResource> = await forge.client.patch(
      `v1/tickets/${ticket_id}/runs/${run_id}`,
      body,
      { headers: pod },
    );

    expect(status).toBe(HttpStatusCodes.OK);

    return run;
  }

  function requestedRun(fields: Partial<RunSummary> = {}): RunSummary {
    const run: RunSummary = {
      id: expect.any(String),
      station: 'plan',
      status: 'requested',
      attempt: 1,
      created: expect.any(String),
      ...fields,
    };

    return run;
  }

  // NOTE: the whole run a report that ends it answers with
  function endedRun(
    { ticket_id, run_id }: StationRequested,
    fields: Partial<RunResource>,
  ): RunResource {
    const run: RunResource = {
      id: run_id,
      ticket_id,
      station: 'plan',
      attempt: 1,
      status: 'succeeded',
      created: expect.any(String),
      finished: expect.any(String),
      modified: expect.any(String),
      ...fields,
    };

    return run;
  }

  beforeAll(async function () {
    Object.assign(signIn, await signInSettings(provider, forge));

    const services: SignInServices = await buildSignInServices(pool, pipeline);

    ({ producer, ticketsService } = services);

    const app: Koa = services.app;

    await forge.start(app);
  });

  beforeEach(function () {
    pipeline.stations = pipelineOn('claude-opus-5-5').stations;
    signIn.AUTH_DISABLED = false;
    signIn.AI_CREDENTIALS_KEY = 'a1'.repeat(32);
    signIn.BUDGET_TICKET_CAP_USD = cap;
    signIn.BUDGET_MONTHLY_USD = undefined;
    signIn.RUN_REQUESTED_TIMEOUT = 900_000;
    signIn.LLM_BASE_URL = 'http://litellm.litellm.svc:4000/v1';
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await pool.end();
  });

  describe('When a run is requested', function () {
    it("should pay with the creator's plan and send a run code", async function () {
      const person: SignedIn = await forge.signInWithPlan();
      const { id, runs }: Ticket = await forge.createTicketOf(person);
      const [message]: StationRequested[] = messagesOf(id);

      expect(runs).toEqual([requestedRun({ paid_by: 'plan' })]);
      expect(message).toEqual({
        run_id: runs[0].id,
        ticket_id: id,
        ticket_key: expect.any(String),
        station: 'plan',
        agent_type: 'plan',
        attempt: 1,
        repositories: ['Grey-Mother/forge'],
        organization: ORGANIZATION,
        run_code: expect.stringMatching(/^[0-9a-f]{64}$/),
        mcp_code: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    });

    it('should use LiteLLM for a person with no token', async function () {
      const person: SignedIn = await forge.signInWith('member');
      const { id, runs }: Ticket = await forge.createTicketOf(person);
      const [message]: StationRequested[] = messagesOf(id);

      expect(runs).toEqual([requestedRun({ paid_by: 'gateway', fallback_reason: 'no_token' })]);
      expect(message).not.toHaveProperty('run_code');
    });

    it('should name no payer while there is no key', async function () {
      const person: SignedIn = await forge.signInWithPlan();

      signIn.AI_CREDENTIALS_KEY = undefined;

      const { id, runs }: Ticket = await forge.createTicketOf(person);
      const [message]: StationRequested[] = messagesOf(id);

      expect(runs).toEqual([requestedRun()]);
      expect(message).not.toHaveProperty('run_code');
    });

    it("should not use the creator's plan while sign-in is off", async function () {
      const person: SignedIn = await forge.signInWithPlan();
      const saved: Ticket = await forge.createTicketOf(person, { status: 'ready' });

      signIn.AUTH_DISABLED = true;

      const { runs }: Ticket = await updateTicket(saved, { status: 'in_progress' }, person);
      const [message]: StationRequested[] = messagesOf(saved.id);

      expect(runs).toEqual([requestedRun({ paid_by: 'gateway', fallback_reason: 'no_token' })]);
      expect(message).not.toHaveProperty('run_code');
    });

    it("should not use someone else's plan", async function () {
      await forge.signInWithPlan();

      const person: SignedIn = await forge.signInWith('member');
      const { runs }: Ticket = await forge.createTicketOf(person);

      expect(runs).toEqual([requestedRun({ paid_by: 'gateway', fallback_reason: 'no_token' })]);
    });

    it.each<{ model?: string; run: Partial<RunSummary>; hasCode: boolean }>([
      { model: 'claude-opus-5-5', run: { paid_by: 'plan' }, hasCode: true },
      { model: undefined, run: { paid_by: 'gateway' }, hasCode: false },
      {
        model: 'bedrock/us.anthropic.claude-opus-5-5',
        run: { paid_by: 'gateway' },
        hasCode: false,
      },
      { model: 'gpt-5', run: { paid_by: 'gateway' }, hasCode: false },
    ])(
      'should mark a run on the model $model $run.paid_by',
      async function ({ model, run, hasCode }) {
        const person: SignedIn = await forge.signInWithPlan();
        const saved: Ticket = await forge.createTicketOf(person, { status: 'ready' });

        // NOTE: the pipeline forge loaded decides, not the ticket's copy
        pipeline.stations = pipelineOn(model).stations;

        const started: Ticket = await updateTicket(saved, { status: 'in_progress' }, person);
        const [message]: StationRequested[] = messagesOf(saved.id);

        expect(started.runs).toEqual([requestedRun(run)]);
        expect('run_code' in message).toBe(hasCode);
      },
    );

    it('should use LiteLLM once the key was changed', async function () {
      const person: SignedIn = await forge.signInWithPlan();

      signIn.AI_CREDENTIALS_KEY = 'b2'.repeat(32);

      const { runs }: Ticket = await forge.createTicketOf(person);

      expect(runs).toEqual([requestedRun({ paid_by: 'gateway', fallback_reason: 'no_token' })]);
    });

    it('should use LiteLLM once the creator was removed', async function () {
      const person: SignedIn = await forge.signInWithPlan();
      const admin: SignedIn = await forge.signInWith('admin');
      const saved: Ticket = await forge.createTicketOf(person, { status: 'ready' });

      await forge.updateUser(person.user.id, { status: 'disabled' });

      const { runs }: Ticket = await updateTicket(saved, { status: 'in_progress' }, admin);

      expect(runs).toEqual([requestedRun({ paid_by: 'gateway', fallback_reason: 'no_token' })]);
    });

    it('should not use the token of a removed creator that is still stored', async function () {
      const person: SignedIn = await forge.signInWithPlan();
      const admin: SignedIn = await forge.signInWith('admin');
      const saved: Ticket = await forge.createTicketOf(person, { status: 'ready' });

      await removeKeepingPlan(person);

      const { runs }: Ticket = await updateTicket(saved, { status: 'in_progress' }, admin);

      expect(runs).toEqual([requestedRun({ paid_by: 'gateway', fallback_reason: 'no_token' })]);
    });
  });

  describe('When a pod asks for the token of its run', function () {
    const refused: Answer = {
      status: HttpStatusCodes.FORBIDDEN,
      body: { description: 'This code does not open this run' },
    };

    const noPlan: Answer = {
      status: HttpStatusCodes.NOT_FOUND,
      body: { description: "The ticket's creator has no claude plan to use" },
    };

    let person: SignedIn;
    let token: string;
    let message: StationRequested;

    beforeEach(async function () {
      token = buildAiToken();
      person = await forge.signInWithPlan(token);

      const { id }: Ticket = await forge.createTicketOf(person);

      [message] = messagesOf(id);
    });

    it("should give the token of the creator's plan for the run code", async function () {
      const answer: Answer = await askToken(message);

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: { provider: 'claude', token },
      });
    });

    it("should give the creator's token when someone else causes the run", async function () {
      const other: SignedIn = await forge.signInWithPlan();
      const saved: Ticket = await forge.createTicketOf(person, { status: 'ready' });

      await updateTicket(saved, { status: 'in_progress' }, other);

      const [started]: StationRequested[] = messagesOf(saved.id);
      const answer: Answer = await askToken(started);

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: { provider: 'claude', token },
      });
    });

    it("should refuse a made-up code and another run's code", async function () {
      const { id }: Ticket = await forge.createTicketOf(person);
      const [other]: StationRequested[] = messagesOf(id);
      const madeUp: Answer = await askToken({ ...message, run_code: 'f'.repeat(64) });
      const others: Answer = await askToken({ ...message, run_code: other.run_code });

      expect([madeUp, others]).toEqual([refused, refused]);
    });

    it.each([
      {
        name: 'no code',
        code: undefined,
        description: '["headers should have required property \'x-run-code\'"]',
      },
      {
        name: 'a code that is not hex',
        code: 'z'.repeat(64),
        description: '["headers/x-run-code should match pattern \\"^[0-9a-f]{64}$\\""]',
      },
      {
        name: 'a short code',
        code: 'a'.repeat(63),
        description: '["headers/x-run-code should match pattern \\"^[0-9a-f]{64}$\\""]',
      },
    ])('should answer 400 to $name', async function ({ code, description }) {
      const answer: Answer = await askToken({ ...message, run_code: code });

      expect(answer).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description },
      });
    });

    it("should not find the run through another person's ticket", async function () {
      const other: SignedIn = await forge.signInWithPlan();
      const { id }: Ticket = await forge.createTicketOf(other);
      const answer: Answer = await askToken({ ...message, ticket_id: id });

      expect(answer).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${message.run_id}' does not exist` },
      });
    });

    it('should refuse the right code once the run started', async function () {
      await report(message, { status: 'running' });

      const answer: Answer = await askToken(message);

      expect(answer).toEqual({
        status: HttpStatusCodes.FORBIDDEN,
        body: { description: `Run '${message.run_id}' is no longer requested` },
      });
    });

    it('should not find the run of a cancelled ticket', async function () {
      const { ticket_id: id }: StationRequested = message;

      await forge.client.patch(
        `v1/tickets/${id}`,
        { status: 'cancelled' },
        { headers: person.headers },
      );

      const answer: Answer = await askToken(message);

      expect(answer).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${id}' was cancelled` },
      });
    });

    it('should have nothing to give once the token was removed', async function () {
      const url: string = 'v1/users/me/ai-credentials/claude';

      await forge.client.delete(url, { headers: person.headers });

      const answer: Answer = await askToken(message);

      expect(answer).toEqual(noPlan);
    });

    it('should have nothing to give once the person was removed', async function () {
      await forge.updateUser(person.user.id, { status: 'disabled' });

      const answer: Answer = await askToken(message);

      expect(answer).toEqual(noPlan);
    });

    it('should not give the token of a removed person that is still stored', async function () {
      await removeKeepingPlan(person);

      const answer: Answer = await askToken(message);

      expect(answer).toEqual(noPlan);
    });

    it("should not give a token copied from someone else's plan", async function () {
      const other: SignedIn = await forge.signInWithPlan();
      const secret: string = await DB.getAiSecret(other.user.id);

      // NOTE: as someone who can write the table could, but no API can
      await DB.putAiSecret(person.user.id, secret);

      const answer: Answer = await askToken(message);

      expect(answer).toEqual(noPlan);
    });

    it.each([
      { name: 'the key was changed', change: { AI_CREDENTIALS_KEY: 'b2'.repeat(32) } },
      { name: 'the key was taken away', change: { AI_CREDENTIALS_KEY: undefined } },
    ])('should refuse an old code once $name', async function ({ change }) {
      Object.assign(signIn, change);

      const answer: Answer = await askToken(message);

      expect(answer).toEqual(refused);
    });

    it("should not give the creator's token once sign-in was turned off", async function () {
      signIn.AUTH_DISABLED = true;

      const answer: Answer = await askToken(message);

      expect(answer).toEqual(noPlan);
    });

    it('should never log a token or a run code', async function () {
      const malformed: string = `{"token":"${token}"`;

      await askToken(message);
      await forge.saveAiPlan(person.headers, `${token}\n`);
      await forge.saveAiPlan(person.headers, token.padEnd(1_001, 'a'));
      await forge.client.put('v1/users/me/ai-credentials/claude', malformed, {
        headers: { ...person.headers, 'content-type': 'application/json' },
      });

      const log: string = logged.join('');

      expect(log).toContain(message.run_id);
      expect(log).not.toContain(token);
      expect(log).not.toContain(message.run_code);
    });
  });

  describe('When sign-in is off and the one plan is saved', function () {
    let token: string;

    async function createTicket(headers: Record<string, string> = {}): Promise<Ticket> {
      const { status, data }: AxiosResponse<Ticket> = await forge.createTicket(
        { ...buildTicketInput(), risk: { level: 'R1' } },
        { ...pod, ...headers },
      );

      expect(status).toBe(HttpStatusCodes.CREATED);

      return data;
    }

    async function readPlans(): Promise<AiCredential[]> {
      const { data }: AxiosResponse<AiCredentialList> = await forge.client.get(
        'v1/users/me/ai-credentials',
        { headers: pod },
      );

      return data.data;
    }

    beforeEach(async function () {
      token = buildAiToken();
      signIn.AUTH_DISABLED = true;

      const { status }: AxiosResponse = await forge.saveAiPlan(pod, token);

      expect(status).toBe(HttpStatusCodes.OK);
    });

    afterEach(async function () {
      await DB.deleteUser(LocalUser.ID);
    });

    it.each<{ name: string; headers: Record<string, string> }>([
      { name: 'nobody', headers: {} },
      { name: 'someone', headers: { 'x-user-id': `maya-${randomUUID()}` } },
    ])('should pay with it for a ticket $name is named on', async function ({ headers }) {
      const { id, runs }: Ticket = await createTicket(headers);
      const [message]: StationRequested[] = messagesOf(id);
      const answer: Answer = await askToken(message);

      expect(runs).toEqual([requestedRun({ paid_by: 'plan' })]);
      expect(message.run_code).toMatch(/^[0-9a-f]{64}$/);
      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: { provider: 'claude', token },
      });
    });

    it('should show on it why it could not pay', async function () {
      const { id }: Ticket = await createTicket();
      const [message]: StationRequested[] = messagesOf(id);

      await report(message, { status: 'failed', fallback_reason: 'limit' });

      const plans: AiCredential[] = await readPlans();

      expect(plans).toEqual([
        {
          user_id: LocalUser.ID,
          provider: 'claude',
          problem: 'limit',
          last_failed: expect.any(String),
          created: expect.any(String),
        },
      ]);
    });

    it('should pay for nothing once sign-in is on', async function () {
      signIn.AUTH_DISABLED = false;

      const person: SignedIn = await forge.signInWith('member');
      const { runs }: Ticket = await forge.createTicketOf(person);

      expect(runs).toEqual([requestedRun({ paid_by: 'gateway', fallback_reason: 'no_token' })]);
    });

    it('should not give its token for an anonymous ticket once sign-in is on', async function () {
      const { id, user_id }: Ticket = await createTicket();
      const [message]: StationRequested[] = messagesOf(id);

      signIn.AUTH_DISABLED = false;

      const answer: Answer = await askToken(message);

      expect(user_id).toBe('anonymous');
      expect(answer).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: "The ticket's creator has no claude plan to use" },
      });
    });

    it('should not pay for the next run of an anonymous ticket once sign-in is on', async function () {
      const { id, user_id }: Ticket = await createTicket();
      const [message]: StationRequested[] = messagesOf(id);

      signIn.AUTH_DISABLED = false;

      const { headers }: SignedIn = await forge.signInWith('member');

      await report(message, { status: 'failed', error: 'clone failed' });

      const { data }: AxiosResponse<Ticket> = await forge.client.get(`v1/tickets/${id}`, {
        headers,
      });

      expect(user_id).toBe('anonymous');
      expect(data.runs[1]).toEqual(
        requestedRun({ attempt: 2, paid_by: 'gateway', fallback_reason: 'no_token' }),
      );
    });

    it('should not show a problem of an anonymous ticket on it once sign-in is on', async function () {
      const { id }: Ticket = await createTicket();
      const [message]: StationRequested[] = messagesOf(id);

      signIn.AUTH_DISABLED = false;

      await report(message, { status: 'failed', fallback_reason: 'limit' });

      signIn.AUTH_DISABLED = true;

      const plans: AiCredential[] = await readPlans();

      expect(plans).toEqual([
        { user_id: LocalUser.ID, provider: 'claude', created: expect.any(String) },
      ]);
    });
  });

  describe('When a run on a plan reports', function () {
    let person: SignedIn;
    let ticket: Ticket;
    let run: StationRequested;

    function latestOf({ id }: Ticket): StationRequested {
      const messages: StationRequested[] = messagesOf(id);
      const latest: StationRequested = messages[messages.length - 1];

      return latest;
    }

    async function readTicket(): Promise<Ticket> {
      const { data }: AxiosResponse<Ticket> = await forge.client.get(`v1/tickets/${ticket.id}`, {
        headers: person.headers,
      });

      return data;
    }

    async function readPlan(): Promise<AiCredential> {
      const { data }: AxiosResponse<AiCredentialList> = await forge.client.get(
        'v1/users/me/ai-credentials',
        { headers: person.headers },
      );

      const [plan]: AiCredential[] = data.data;

      return plan;
    }

    async function readSpend(): Promise<number> {
      const { data }: AxiosResponse<Budget> = await forge.client.get('v1/budget', {
        headers: pod,
      });

      const spent: number = data.spent_usd;

      return spent;
    }

    // NOTE: times are in ms, so a token saved in the ms its run started would count as the run's own
    async function nextMs(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    beforeEach(async function () {
      person = await forge.signInWithPlan();
      ticket = await forge.createTicketOf(person);
      run = latestOf(ticket);
    });

    it.each<{ reason: AiProblem }>([{ reason: 'refused' }, { reason: 'limit' }])(
      'should show $reason on the run and on the plan, and retry on LiteLLM, then try the plan again',
      async function ({ reason }) {
        const { created }: AiCredential = await readPlan();
        const reported: RunResource = await report(run, {
          status: 'failed',
          fallback_reason: reason,
        });
        const plan: AiCredential = await readPlan();
        const retry: StationRequested = latestOf(ticket);
        const { runs: retried }: Ticket = await readTicket();

        await report(retry, { status: 'succeeded' });

        const next: StationRequested = latestOf(ticket);
        const { runs }: Ticket = await readTicket();

        expect(reported).toEqual(
          endedRun(run, { status: 'failed', paid_by: 'plan', fallback_reason: reason }),
        );

        expect(plan).toEqual({
          user_id: person.user.id,
          provider: 'claude',
          problem: reason,
          last_failed: expect.any(String),
          created,
        });

        expect(retry).not.toHaveProperty('run_code');
        expect(retried[1]).toEqual(
          requestedRun({ attempt: 2, paid_by: 'gateway', fallback_reason: reason }),
        );

        expect(next.run_code).toEqual(expect.any(String));
        expect(runs[2]).toEqual(requestedRun({ station: 'build', paid_by: 'plan' }));
      },
    );

    it('should not count a run the plan could not pay for as an attempt', async function () {
      await report(run, { status: 'failed', fallback_reason: 'limit' });
      await report(latestOf(ticket), { status: 'failed', error: 'clone failed' });

      const { status, runs }: Ticket = await readTicket();

      expect(status).toBe('in_progress');
      expect(runs[2]).toEqual(
        requestedRun({ attempt: 3, paid_by: 'gateway', fallback_reason: 'limit' }),
      );

      await report(latestOf(ticket), { status: 'failed', error: 'clone failed' });

      const { status: last }: Ticket = await readTicket();

      expect(last).toBe('failed');
    });

    it('should retry on LiteLLM a retried ticket whose plan cannot pay, whatever failed before', async function () {
      await report(run, { status: 'failed', error: 'clone failed' });
      await report(latestOf(ticket), { status: 'failed', error: 'clone failed' });

      const { status: stopped }: Ticket = await readTicket();

      await updateTicket(ticket, { status: 'in_progress' }, person);
      await report(latestOf(ticket), { status: 'failed', fallback_reason: 'limit' });

      const { status, runs }: Ticket = await readTicket();

      await report(latestOf(ticket), { status: 'failed', error: 'clone failed' });

      const { status: last }: Ticket = await readTicket();

      expect(stopped).toBe('failed');
      expect(status).toBe('in_progress');
      expect(runs[3]).toEqual(
        requestedRun({ attempt: 4, paid_by: 'gateway', fallback_reason: 'limit' }),
      );

      expect(last).toBe('failed');
    });

    it('should not count a run whose token was removed as an attempt', async function () {
      const url: string = 'v1/users/me/ai-credentials/claude';

      await forge.client.delete(url, { headers: person.headers });

      const reported: RunResource = await report(run, {
        status: 'failed',
        fallback_reason: 'no_token',
      });

      const retry: StationRequested = latestOf(ticket);

      await report(retry, { status: 'failed', error: 'clone failed' });

      const { status, runs }: Ticket = await readTicket();

      await report(latestOf(ticket), { status: 'failed', error: 'clone failed' });

      const { status: last }: Ticket = await readTicket();

      expect(reported).toEqual(
        endedRun(run, { status: 'failed', paid_by: 'plan', fallback_reason: 'no_token' }),
      );

      expect(retry).not.toHaveProperty('run_code');
      expect(status).toBe('in_progress');
      expect(runs[2]).toEqual(
        requestedRun({ attempt: 3, paid_by: 'gateway', fallback_reason: 'no_token' }),
      );

      expect(last).toBe('failed');
    });

    it('should retry on LiteLLM a run that got no token, also when forge can still read one', async function () {
      await report(run, { status: 'failed', fallback_reason: 'no_token' });

      const { runs }: Ticket = await readTicket();

      expect(latestOf(ticket)).not.toHaveProperty('run_code');
      expect(runs[1]).toEqual(
        requestedRun({ attempt: 2, paid_by: 'gateway', fallback_reason: 'no_token' }),
      );
    });

    it('should not blame the plan for a token its pod did not find', async function () {
      const before: AiCredential = await readPlan();

      await report(run, { status: 'failed', fallback_reason: 'no_token' });

      const after: AiCredential = await readPlan();

      expect(after).toEqual(before);
    });

    it('should clear the problem once a later run on the plan succeeds', async function () {
      await report(run, { status: 'failed', fallback_reason: 'limit' });

      const before: AiCredential = await readPlan();
      const next: Ticket = await forge.createTicketOf(person);

      await report(latestOf(next), { status: 'succeeded' });

      const after: AiCredential = await readPlan();

      expect(before.problem).toBe('limit');
      expect(after).toEqual({
        user_id: person.user.id,
        provider: 'claude',
        created: before.created,
      });
    });

    it('should not blame a token saved after the run started', async function () {
      await report(run, { status: 'running' });
      await nextMs();

      const { data: saved }: AxiosResponse<AiCredential> = await forge.saveAiPlan(person.headers);

      await report(run, { status: 'failed', fallback_reason: 'refused' });

      const plan: AiCredential = await readPlan();

      expect(plan).toEqual(saved);
    });

    it('should blame a token saved before the run started, as its pod reads the newest', async function () {
      await forge.saveAiPlan(person.headers);
      await nextMs();
      await report(run, { status: 'running' });
      await report(run, { status: 'failed', fallback_reason: 'refused' });

      const plan: AiCredential = await readPlan();

      expect(plan.problem).toBe('refused');
    });

    it('should not take a reason from a run on LiteLLM', async function () {
      const other: SignedIn = await forge.signInWith('member');
      const requested: Ticket = await forge.createTicketOf(other);
      const message: StationRequested = latestOf(requested);
      const reported: RunResource = await report(message, {
        status: 'succeeded',
        fallback_reason: 'limit',
        usage: { cost: 2 },
      });

      expect(reported).toEqual(
        endedRun(message, {
          usage: { cost: 2 },
          cost_usd: 2,
          paid_by: 'gateway',
          fallback_reason: 'no_token',
        }),
      );
    });

    it('should skip a reason it does not know and keep the work', async function () {
      const reported: RunResource = await report(run, {
        status: 'succeeded',
        summary: 'Planned it.',
        fallback_reason: { made: 'up-reason' },
      });

      expect(reported).toEqual(endedRun(run, { summary: 'Planned it.', paid_by: 'plan' }));
    });

    it("should not count the cost a plan's run reports", async function () {
      signIn.BUDGET_MONTHLY_USD = 0;

      await askToken(run);

      const before: number = await readSpend();
      const reported: RunResource = await report(run, {
        status: 'succeeded',
        usage: { model: 'opus', input_tokens: 10, cost: 7 },
      });

      const after: number = await readSpend();
      const { cost_usd }: Ticket = await readTicket();

      expect(reported).toEqual(
        endedRun(run, { paid_by: 'plan', usage: { model: 'opus', input_tokens: 10 } }),
      );

      expect({ after, cost_usd }).toEqual({ after: before, cost_usd: 0 });
    });

    it('should count the cost of a run whose pod never took the token, as LiteLLM paid', async function () {
      signIn.BUDGET_MONTHLY_USD = 0;

      const before: number = await readSpend();
      const reported: RunResource = await report(run, { status: 'succeeded', usage: { cost: 7 } });
      const after: number = await readSpend();
      const { cost_usd }: Ticket = await readTicket();

      expect(reported).toEqual(
        endedRun(run, { paid_by: 'gateway', usage: { cost: 7 }, cost_usd: 7 }),
      );

      expect({ spent: after - before, cost_usd }).toEqual({ spent: 7, cost_usd: 7 });
    });

    it('should retry on the plan a run that failed for another reason', async function () {
      await report(run, { status: 'failed', error: 'clone failed' });

      const { runs }: Ticket = await readTicket();

      expect(runs[1]).toEqual(requestedRun({ attempt: 2, paid_by: 'plan' }));
    });

    it('should still retry on LiteLLM when a person approves the budget gate that held it', async function () {
      signIn.BUDGET_TICKET_CAP_USD = 0;
      await report(run, { status: 'failed', fallback_reason: 'limit' });

      const { gate }: Ticket = await readTicket();

      await forge.client.patch(
        `v1/gates/${gate?.id}`,
        { status: 'approved' },
        { headers: person.headers },
      );

      const { runs }: Ticket = await readTicket();
      const retry: StationRequested = latestOf(ticket);

      expect(gate?.kind).toBe('budget');
      expect(runs[1]).toEqual(
        requestedRun({ attempt: 2, paid_by: 'gateway', fallback_reason: 'limit' }),
      );

      expect(retry).not.toHaveProperty('run_code');
    });

    it("should not store the cost of a plan's report that comes after a cancel", async function () {
      await askToken(run);
      await updateTicket(ticket, { status: 'cancelled' }, person);

      const late: RunResource = await report(run, { status: 'succeeded', usage: { cost: 4 } });

      expect(late).toEqual(
        endedRun(run, { status: 'failed', error: 'cancelled', paid_by: 'plan' }),
      );
    });

    it('should store the cost of a late report whose pod never took the token', async function () {
      await updateTicket(ticket, { status: 'cancelled' }, person);

      const late: RunResource = await report(run, { status: 'succeeded', usage: { cost: 4 } });

      expect(late).toEqual(
        endedRun(run, {
          status: 'failed',
          error: 'cancelled',
          paid_by: 'gateway',
          usage: { cost: 4 },
          cost_usd: 4,
        }),
      );
    });
  });

  describe('When there is no gateway', function () {
    let person: SignedIn;

    function latestOf({ id }: Ticket): StationRequested {
      const messages: StationRequested[] = messagesOf(id);
      const latest: StationRequested = messages[messages.length - 1];

      return latest;
    }

    async function readTicket({ id }: Ticket): Promise<Ticket> {
      const { data }: AxiosResponse<Ticket> = await forge.client.get(`v1/tickets/${id}`, {
        headers: person.headers,
      });

      return data;
    }

    beforeEach(async function () {
      signIn.LLM_BASE_URL = '';
      person = await forge.signInWithPlan();
    });

    it.each<{ reason: FallbackReason }>([
      { reason: 'no_token' },
      { reason: 'refused' },
      { reason: 'limit' },
    ])('should fail the ticket with $reason and request no other run', async function ({ reason }) {
      const ticket: Ticket = await forge.createTicketOf(person);
      const run: StationRequested = latestOf(ticket);
      const reported: RunResource = await report(run, {
        status: 'failed',
        fallback_reason: reason,
      });

      const { status, runs }: Ticket = await readTicket(ticket);

      expect(reported).toEqual(
        endedRun(run, { status: 'failed', paid_by: 'plan', fallback_reason: reason }),
      );

      expect(status).toBe('failed');
      expect(runs).toEqual([
        requestedRun({
          status: 'failed',
          paid_by: 'plan',
          fallback_reason: reason,
          finished: expect.any(String),
        }),
      ]);
    });

    it('should wait for a person when the plan cannot pay for a build', async function () {
      const ticket: Ticket = await forge.createTicketOf(person);

      await report(latestOf(ticket), { status: 'succeeded' });
      await report(latestOf(ticket), { status: 'failed', fallback_reason: 'limit' });

      const { status, station, runs }: Ticket = await readTicket(ticket);

      expect({ status, station }).toEqual({ status: 'waiting', station: 'build' });
      expect(runs).toHaveLength(2);
    });

    it('should start a new run on the plan when a person saves a token and retries', async function () {
      const other: SignedIn = await forge.signInWith('member');
      const ticket: Ticket = await forge.createTicketOf(other);
      const first: StationRequested = latestOf(ticket);
      const refused: Answer = await askToken(first);

      await report(first, { status: 'failed', fallback_reason: 'no_token' });
      await forge.saveAiPlan(other.headers);

      const { runs }: Ticket = await updateTicket(ticket, { status: 'in_progress' }, other);
      const answer: Answer = await askToken(latestOf(ticket));

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: { provider: 'claude', token: expect.any(String) },
      });

      expect(refused).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: "The ticket's creator has no claude plan to use" },
      });

      expect(ticket.runs).toEqual([requestedRun({ paid_by: 'plan' })]);
      expect(runs[1]).toEqual(requestedRun({ attempt: 2, paid_by: 'plan' }));
    });

    it('should use the plan for a model no plan covers', async function () {
      pipeline.stations = pipelineOn('gpt-5').stations;

      const { runs }: Ticket = await forge.createTicketOf(person);

      expect(runs).toEqual([requestedRun({ paid_by: 'plan' })]);
    });

    it('should retry a run that failed for another reason', async function () {
      const ticket: Ticket = await forge.createTicketOf(person);

      await report(latestOf(ticket), { status: 'failed', error: 'clone failed' });

      const { runs }: Ticket = await readTicket(ticket);

      expect(runs[1]).toEqual(requestedRun({ attempt: 2, paid_by: 'plan' }));
    });

    it('should not name the gateway as payer for a cost without a token', async function () {
      const run: StationRequested = latestOf(await forge.createTicketOf(person));
      const reported: RunResource = await report(run, { status: 'succeeded', usage: { cost: 7 } });

      expect(reported).toMatchObject({ paid_by: 'plan' });
      expect(reported).not.toHaveProperty('cost_usd');
    });
  });

  // NOTE: the budget holds LiteLLM runs here, so the sweep never touches a run of another test file
  describe('When a requested run is overdue in a month over budget', function () {
    // NOTE: under the timeout of the running app, which sweeps the same database
    const OVERDUE: number = 300_000;

    async function readRuns({ id }: Ticket, { headers }: SignedIn): Promise<RunSummary[]> {
      const { data }: AxiosResponse<Ticket> = await forge.client.get(`v1/tickets/${id}`, {
        headers,
      });

      const { runs }: Ticket = data;

      return runs;
    }

    it.each([
      { name: 'is spent', change: { BUDGET_MONTHLY_USD: 0 } },
      { name: 'cannot be read', change: { BUDGET_MONTHLY_USD: 100 }, unread: true },
    ])('should fail a plan run and hold a LiteLLM run when the budget $name', async function (row) {
      const person: SignedIn = await forge.signInWithPlan();
      const other: SignedIn = await forge.signInWith('member');
      const onPlan: Ticket = await forge.createTicketOf(person);
      const onLiteLLM: Ticket = await forge.createTicketOf(other);

      // NOTE: no API ages a run or starts the sweep
      await DB.backdateRun(onPlan.runs[0].id, OVERDUE);
      await DB.backdateRun(onLiteLLM.runs[0].id, OVERDUE);
      Object.assign(signIn, row.change, { RUN_REQUESTED_TIMEOUT: OVERDUE - 60_000 });

      if (row.unread)
        vi.spyOn(BudgetService.prototype, 'isHeld').mockRejectedValueOnce(new Error('down'));

      await ticketsService.sweep();

      const planRuns: RunSummary[] = await readRuns(onPlan, person);
      const gatewayRuns: RunSummary[] = await readRuns(onLiteLLM, other);

      expect(planRuns).toEqual([
        {
          ...onPlan.runs[0],
          status: 'failed',
          created: expect.any(String),
          finished: expect.any(String),
        },
        requestedRun({ attempt: 2, paid_by: 'plan' }),
      ]);

      expect(gatewayRuns).toEqual([{ ...onLiteLLM.runs[0], created: expect.any(String) }]);
    });
  });

  describe('When a ticket is at its cap', function () {
    it('should start a plan run', async function () {
      const person: SignedIn = await forge.signInWithPlan();

      signIn.BUDGET_TICKET_CAP_USD = 0;

      const ticket: Ticket = await forge.createTicketOf(person);

      expect(ticket.status).toBe('in_progress');
      expect(ticket.runs).toEqual([requestedRun({ paid_by: 'plan' })]);
      expect(ticket).not.toHaveProperty('gate');
    });

    it('should hold a LiteLLM run', async function () {
      const person: SignedIn = await forge.signInWith('member');

      signIn.BUDGET_TICKET_CAP_USD = 0;

      const ticket: Ticket = await forge.createTicketOf(person);

      expect(ticket.status).toBe('waiting');
      expect(ticket.runs).toEqual([]);
      expect(ticket.gate?.kind).toBe('budget');
    });
  });
});
