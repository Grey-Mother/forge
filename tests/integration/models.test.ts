import { PipelineStation, PipelineAgent } from '../../src/servers/pipeline/pipeline.types';
import { buildSignInServices, signInSettings, SignInServices } from '../utils/sign-in-app';
import { buildPipelineAgent, buildPipelineCheck, buildPipeline } from '../utils/builders';
import { RunInstructions, Ticket } from '../../src/servers/tickets/tickets.types';
import { AgentSettings, Effort } from '../../src/servers/models/models.types';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { LlmGatewayFake, ServedForge, Answer } from '../utils/models';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { CreatedToken } from '../../src/servers/tokens/tokens.types';
import { SignInForge, SignedIn, bearer } from '../utils/sign-in';
import { Role } from '../../src/servers/users/users.types';
import { buildInstructions } from '../utils/builders';
import { Middleware, Context, Next } from 'koa';
import HttpStatusCodes from 'http-status-codes';
import { OidcFake } from '../utils/oidc';
import { randomUUID } from 'crypto';
import DB from '../utils/db';
import { vi } from 'vitest';
import { Pool } from 'pg';

const signIn: Record<string, unknown> = vi.hoisted(() => ({}));

// NOTE: the running app has sign-in off and no gateway (.env), so these tests serve their own
vi.mock('../../src/helpers/env', async (importOriginal) => {
  const { env: loaded }: { env: object } = await importOriginal();
  const env: object = Object.assign(signIn, loaded, { AUTH_DISABLED: false, LOG_LEVEL: 'silent' });

  return { env };
});

// NOTE: it looks for the package.json of the program that loaded it, which vitest has not
vi.mock('prometheus-api-metrics', () => ({
  koaMiddleware: (): Middleware => (_ctx: Context, next: Next) => next(),
}));

describe('Models and effort', function () {
  const provider: OidcFake = new OidcFake();
  const forge: SignInForge = new SignInForge(provider);
  const gateway: LlmGatewayFake = new LlmGatewayFake();
  const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const all: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  const listed: string[] = [
    'bedrock/claude-opus-5-6',
    'claude-haiku-4-5',
    'claude-opus-4-5',
    'claude-opus-5-6',
    'claude-sonnet-5-6',
  ];

  const allowed: string = listed.join(', ');
  // NOTE: a worker, a check and an advisor on the default model, and a check that is off
  const byDefault: Partial<PipelineAgent> = { model: 'claude-opus-5-6', model_from: 'default' };
  const pipeline: Pipeline = buildPipeline({
    stations: [
      {
        key: 'plan',
        max_rounds: 1,
        work: buildPipelineAgent('planner', byDefault),
        checks: [
          { ...buildPipelineCheck('dod_scope_checker'), ...byDefault },
          { ...buildPipelineCheck('feasibility', false), ...byDefault },
        ],
        advisors: [{ ...buildPipelineCheck('cost_estimator'), ...byDefault }],
      },
      { key: 'build', max_rounds: 1, work: buildPipelineAgent('builder') },
      { key: 'review', max_rounds: 1, work: buildPipelineAgent('reviewer') },
      { key: 'deploy', max_rounds: 1, work: buildPipelineAgent('promoter') },
    ],
  });

  // NOTE: that pipeline with other values for the agents named
  function pipelineWith(values: Record<string, Partial<PipelineAgent>>): Pipeline {
    const stations: Pipeline['stations'] = pipeline.stations.map((station) => {
      const { work, checks, advisors }: PipelineStation = station;
      const changed: PipelineStation = {
        ...station,
        work: { ...work, ...values[work.name] },
        ...(checks && { checks: checks.map((check) => ({ ...check, ...values[check.name] })) }),
        ...(advisors && {
          advisors: advisors.map((advisor) => ({ ...advisor, ...values[advisor.name] })),
        }),
      };

      return changed;
    });

    const changed: Pipeline = { ...pipeline, stations };

    return changed;
  }

  let admin: SignedIn;
  // NOTE: a forge of the test's own, which never read the gateway's list
  let served: ServedForge;

  async function serve(loaded: Pipeline = pipeline): Promise<ServedForge> {
    const { app }: SignInServices = await buildSignInServices(pool, loaded);
    const started: ServedForge = new ServedForge();

    await started.start(app);

    return started;
  }

  async function save(name: string, input: unknown): Promise<Answer> {
    const answer: Answer = await served.saveSettings(name, input, admin.headers);

    return answer;
  }

  function refused(status: number, description: string): Answer {
    const answer: Answer = { status, body: { description } };

    return answer;
  }

  function saved(settings: Partial<AgentSettings>): Answer {
    const answer: Answer = {
      status: HttpStatusCodes.OK,
      body: { ...settings, modified: expect.any(String), modified_by: admin.user.email },
    };

    return answer;
  }

  function cleared(name: string): Answer {
    const answer: Answer = { status: HttpStatusCodes.OK, body: { name } };

    return answer;
  }

  // NOTE: the model and effort GET /v1/pipeline shows for an agent
  async function valuesOf(name: string): Promise<Partial<PipelineAgent>> {
    const { body }: Answer = await served.get('v1/pipeline', admin.headers);
    const { stations }: Pipeline = body as Pipeline;
    const found: PipelineAgent | undefined = stations
      .flatMap(({ work, checks = [], advisors = [] }) => [work, ...checks, ...advisors])
      .find((agent) => agent.name === name);

    const { model, model_from, effort, effort_from }: Partial<PipelineAgent> = found ?? {};
    const values: Partial<PipelineAgent> = { model, model_from, effort, effort_from };

    return values;
  }

  // NOTE: as the agent pod does, with no session
  async function instructionsOf({ id, runs }: Ticket, from: ServedForge = served): Promise<Answer> {
    const url: string = `v1/tickets/${id}/runs/${runs[runs.length - 1].id}/instructions`;
    const answer: Answer = await from.get(url, { 'x-request-id': randomUUID() });

    return answer;
  }

  beforeAll(async function () {
    Object.assign(signIn, await signInSettings(provider, forge), {
      LLM_BASE_URL: await gateway.start(),
      LLM_API_KEY: gateway.key,
      LLM_TIMEOUT: 5_000,
    });

    const { app }: SignInServices = await buildSignInServices(pool, pipeline);

    await forge.start(app);

    admin = await forge.signInWith('admin');
  });

  afterAll(async function () {
    await forge.stop();
    await provider.stop();
    await gateway.stop();
    await pool.end();
  });

  beforeEach(async function () {
    gateway.reset();
    gateway.list(...listed);
    signIn.AI_CREDENTIALS_KEY = undefined;
    served = await serve();
  });

  afterEach(async function () {
    vi.useRealTimers();
    await served.clearSettings(pipeline, admin.headers);
    await served.stop();
  });

  describe('GET /v1/models', function () {
    it('should list the models with their levels to a viewer', async function () {
      const { headers }: SignedIn = await forge.signInWith('viewer');
      const answer: Answer = await served.get('v1/models', headers);

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { source: 'gateway', available: true, fetched: expect.any(String) },
          data: [
            { id: 'bedrock/claude-opus-5-6', efforts: all },
            { id: 'claude-haiku-4-5', efforts: [] },
            { id: 'claude-opus-4-5', efforts: ['low', 'medium', 'high'] },
            { id: 'claude-opus-5-6', efforts: all },
            { id: 'claude-sonnet-5-6', efforts: all },
          ],
        },
      });
    });

    it('should answer 200 and why when the gateway is down', async function () {
      gateway.isDown = true;

      const answer: Answer = await served.get('v1/models', admin.headers);

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: {
            source: 'gateway',
            available: false,
            error: 'The LLM gateway could not be reached (ECONNRESET)',
          },
          data: [],
        },
      });
    });

    it('should answer 401 to nobody', async function () {
      const answer: Answer = await served.get('v1/models', { 'x-request-id': randomUUID() });

      expect(answer).toEqual(refused(HttpStatusCodes.UNAUTHORIZED, 'Sign in first'));
    });
  });

  describe('When there is no gateway', function () {
    let address: unknown;

    beforeEach(async function () {
      address = signIn.LLM_BASE_URL;
      signIn.LLM_BASE_URL = '';
      await served.stop();
      served = await serve();
    });

    afterEach(function () {
      signIn.LLM_BASE_URL = address;
    });

    it('should list the built-in models, and check a saved model against them', async function () {
      const ids: string[] = [
        'claude-fable-5-2',
        'claude-haiku-5-5',
        'claude-opus-5-5',
        'claude-opus-5-6',
        'claude-sonnet-5-5',
        'claude-sonnet-5-6',
      ];

      const answer: Answer = await served.get('v1/models', admin.headers);
      const unlisted: Answer = await save('planner', { model: 'claude-opus-4-5' });
      const taken: Answer = await save('planner', { model: 'claude-fable-5-2' });

      expect(answer).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          metadata: { source: 'builtin', available: true },
          data: ids.map((id) => ({ id, efforts: all })),
        },
      });

      expect(unlisted).toEqual(
        refused(
          HttpStatusCodes.BAD_REQUEST,
          `Model 'claude-opus-4-5' is not available. Use one of: ${ids.join(', ')}`,
        ),
      );

      expect(taken).toEqual(saved({ name: 'planner', model: 'claude-fable-5-2' }));
      expect(gateway.requests).toEqual([]);
    });
  });

  describe('PUT /v1/pipeline/agents/:name/settings', function () {
    it.each([
      { kind: 'worker', name: 'planner' },
      { kind: 'check', name: 'dod_scope_checker' },
      { kind: 'check that is off', name: 'feasibility' },
      { kind: 'advisor', name: 'cost_estimator' },
    ])('should save, change and clear the values of a $kind', async function ({ name }) {
      const model: string = 'claude-sonnet-5-6';
      const both: Answer = await save(name, { model, effort: 'high' });
      const withBoth: Partial<PipelineAgent> = await valuesOf(name);
      const changed: Answer = await save(name, { effort: 'low' });
      const withChanged: Partial<PipelineAgent> = await valuesOf(name);
      const effortOnly: Answer = await save(name, { model: null });
      const withEffort: Partial<PipelineAgent> = await valuesOf(name);
      const none: Answer = await save(name, { effort: null });
      const withNone: Partial<PipelineAgent> = await valuesOf(name);

      expect([both, changed, effortOnly, none]).toEqual([
        saved({ name, model, effort: 'high' }),
        saved({ name, model, effort: 'low' }),
        saved({ name, effort: 'low' }),
        cleared(name),
      ]);

      expect([withBoth, withChanged, withEffort, withNone]).toEqual([
        { model, model_from: 'agent', effort: 'high', effort_from: 'agent' },
        { model, model_from: 'agent', effort: 'low', effort_from: 'agent' },
        { ...byDefault, effort: 'low', effort_from: 'agent' },
        byDefault,
      ]);
    });

    it('should clear both at once', async function () {
      await save('planner', { model: 'claude-sonnet-5-6', effort: 'high' });

      const answer: Answer = await save('planner', { model: null, effort: null });
      const values: Partial<PipelineAgent> = await valuesOf('planner');

      expect(answer).toEqual(cleared('planner'));
      expect(values).toEqual(byDefault);
    });

    it.each<{ role: Role }>([{ role: 'viewer' }, { role: 'member' }, { role: 'approver' }])(
      'should answer 403 to a $role',
      async function ({ role }) {
        const { headers }: SignedIn = await forge.signInWith(role);
        const answer: Answer = await served.saveSettings('planner', { effort: 'low' }, headers);

        expect(answer).toEqual(
          refused(HttpStatusCodes.FORBIDDEN, `Your role, ${role}, cannot do this`),
        );
      },
    );

    it("should answer 403 to an admin's token, which acts as an approver at most", async function () {
      const { token }: CreatedToken = await forge.createToken(admin.headers, 'approve');
      const answer: Answer = await served.saveSettings('planner', { effort: 'low' }, bearer(token));

      expect(answer).toEqual(
        refused(HttpStatusCodes.FORBIDDEN, 'Your role, approver, cannot do this'),
      );
    });

    it('should hold a save to the levels the gateway declares, not to the table', async function () {
      gateway.declare('claude-opus-5-6', ['low', 'medium']);

      const answer: Answer = await save('planner', { effort: 'high' });

      expect(answer).toEqual(
        refused(
          HttpStatusCodes.BAD_REQUEST,
          "Model 'claude-opus-5-6' does not support the effort 'high'. Use one of: low, medium",
        ),
      );
    });

    it('should answer 404 for an agent the pipeline does not have', async function () {
      const answer: Answer = await save('nobody', { effort: 'low' });

      expect(answer).toEqual(refused(HttpStatusCodes.NOT_FOUND, "Agent 'nobody' does not exist"));
    });

    it.each([
      {
        name: 'no field',
        input: {},
        description: '["body should NOT have fewer than 1 properties"]',
      },
      {
        name: 'an unknown field',
        input: { effort: 'low', speed: 1 },
        description: '["body should NOT have additional properties \'speed\'"]',
      },
      {
        name: 'an unknown level',
        input: { effort: 'extreme' },
        description:
          '["body/effort should be equal to one of the allowed values [low,medium,high,xhigh,max,]"]',
      },
      {
        name: 'a model that is not available',
        input: { model: 'claude-opus-9' },
        description: `Model 'claude-opus-9' is not available. Use one of: ${allowed}`,
      },
      {
        name: 'an empty model',
        input: { model: '' },
        description: `Model '' is not available. Use one of: ${allowed}`,
      },
      {
        name: 'an effort the sent model does not support',
        input: { model: 'claude-opus-4-5', effort: 'max' },
        description:
          "Model 'claude-opus-4-5' does not support the effort 'max'. Use one of: low, medium, high",
      },
      {
        name: 'an effort for a model that takes none',
        input: { model: 'claude-haiku-4-5', effort: 'low' },
        description:
          "Model 'claude-haiku-4-5' does not support the effort 'low'. It takes no effort",
      },
    ])('should answer 400 to $name, and save nothing', async function ({ input, description }) {
      const answer: Answer = await save('planner', input);
      const values: Partial<PipelineAgent> = await valuesOf('planner');

      expect(answer).toEqual(refused(HttpStatusCodes.BAD_REQUEST, description));
      expect(values).toEqual(byDefault);
    });

    it('should answer 400 to an effort of an agent with no model', async function () {
      const answer: Answer = await save('builder', { effort: 'low' });

      expect(answer).toEqual(
        refused(
          HttpStatusCodes.BAD_REQUEST,
          "Agent 'builder' has no model, so save a model with its effort",
        ),
      );
    });

    it('should answer 400 when a new or a cleared model does not fit the saved effort', async function () {
      await save('planner', { model: 'claude-sonnet-5-6', effort: 'max' });
      await save('builder', { model: 'claude-sonnet-5-6', effort: 'max' });

      const changed: Answer = await save('planner', { model: 'claude-opus-4-5' });
      const unset: Answer = await save('builder', { model: null });
      const values: Partial<PipelineAgent> = await valuesOf('planner');

      expect(changed).toEqual(
        refused(
          HttpStatusCodes.BAD_REQUEST,
          "Model 'claude-opus-4-5' does not support the effort 'max'. Use one of: low, medium, high",
        ),
      );

      expect(unset).toEqual(
        refused(
          HttpStatusCodes.BAD_REQUEST,
          "Agent 'builder' has no model, so save a model with its effort",
        ),
      );

      expect(values).toEqual({
        model: 'claude-sonnet-5-6',
        model_from: 'agent',
        effort: 'max',
        effort_from: 'agent',
      });
    });

    it('should save an effort and clear without a list, and answer 503 to a model', async function () {
      gateway.isDown = true;

      const model: Answer = await save('planner', { model: 'claude-opus-5-6' });
      const effort: Answer = await save('planner', { effort: 'low' });
      const asked: number = gateway.requests.length;
      const none: Answer = await save('planner', { effort: null });

      expect([model, effort, none]).toEqual([
        refused(HttpStatusCodes.SERVICE_UNAVAILABLE, 'Service Unavailable'),
        saved({ name: 'planner', effort: 'low' }),
        cleared('planner'),
      ]);

      // NOTE: one for the model and one for the effort; clearing has nothing to check
      expect([asked, gateway.requests.length]).toEqual([2, 2]);
    });

    it('should check a model against the last good list once the gateway is down', async function () {
      await served.get('v1/models', admin.headers);

      gateway.isDown = true;
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 61_000 });

      const known: Answer = await save('planner', { model: 'claude-sonnet-5-6' });
      const unknown: Answer = await save('planner', { model: 'claude-opus-9' });

      expect(gateway.requests).toHaveLength(3);
      expect([known, unknown]).toEqual([
        saved({ name: 'planner', model: 'claude-sonnet-5-6' }),
        refused(
          HttpStatusCodes.BAD_REQUEST,
          `Model 'claude-opus-9' is not available. Use one of: ${allowed}`,
        ),
      ]);
    });

    it('should refuse one of two saves at once whose values do not fit together', async function () {
      const answers: Answer[] = await Promise.all([
        save('planner', { model: 'claude-opus-4-5' }),
        save('planner', { effort: 'max' }),
      ]);

      const refusals: Answer[] = answers.filter(({ status }) => status !== HttpStatusCodes.OK);
      const { model, effort }: Partial<PipelineAgent> = await valuesOf('planner');
      const pairs: object[] = [
        { model: 'claude-opus-4-5', effort: undefined },
        { model: 'claude-opus-5-6', effort: 'max' },
      ];

      // NOTE: the text is the same whichever of the two is saved first
      expect(refusals).toEqual([
        refused(
          HttpStatusCodes.BAD_REQUEST,
          "Model 'claude-opus-4-5' does not support the effort 'max'. Use one of: low, medium, high",
        ),
      ]);

      expect(pairs).toContainEqual({ model, effort });
    });
  });

  describe('When a run asks for its instructions', function () {
    // NOTE: the whole answer to a plan run of a ticket whose agents have these values over the default model
    function given(ticket: Ticket, values: Record<string, Partial<PipelineAgent>>): Answer {
      const effective: Pipeline = pipelineWith(values);
      const body: RunInstructions = buildInstructions(effective, 'plan', ticket);
      const answer: Answer = { status: HttpStatusCodes.OK, body };

      return answer;
    }

    it('should give a ticket created before a save the new values, also after a restart', async function () {
      const ticket: Ticket = await forge.createTicketOf(admin);
      const before: Answer = await instructionsOf(ticket);

      await save('planner', { model: 'claude-sonnet-5-6', effort: 'high' });
      await save('dod_scope_checker', { effort: 'low' });

      const after: Answer = await instructionsOf(ticket);
      const restarted: ServedForge = await serve();
      const again: Answer = await instructionsOf(ticket, restarted);

      await restarted.stop();

      const { system_prompt, subagents }: RunInstructions = after.body as RunInstructions;
      const expected: Answer = given(ticket, {
        planner: { model: 'claude-sonnet-5-6', effort: 'high' },
        dod_scope_checker: { effort: 'low' },
      });

      expect(before).toEqual(given(ticket, {}));
      expect([after, again]).toEqual([expected, expected]);
      expect(system_prompt).toContain(
        '<check name="dod_scope_checker" model="claude-opus-5-6" effort="low">',
      );

      // NOTE: without the check that is off
      expect(subagents).toEqual([
        { name: 'dod_scope_checker', model: 'claude-opus-5-6', effort: 'low' },
        { name: 'cost_estimator', model: 'claude-opus-5-6' },
      ]);
    });

    it('should leave out an inherited effort the model does not support, and still start', async function () {
      const strained: Pipeline = pipelineWith({
        planner: { effort: 'max', effort_from: 'default' },
      });

      const other: ServedForge = await serve(strained);
      const ticket: Ticket = await forge.createTicketOf(admin);
      const inherited: Answer = await instructionsOf(ticket, other);

      await save('planner', { model: 'claude-opus-4-5' });

      const unsupported: Answer = await instructionsOf(ticket, other);

      await other.stop();

      expect(inherited).toEqual(given(ticket, { planner: { effort: 'max' } }));
      expect(unsupported).toEqual(given(ticket, { planner: { model: 'claude-opus-4-5' } }));
    });

    it("should give a run of the chart's pipeline claude-opus-5-6 and effort medium while nothing is saved", async function () {
      const chart: Pipeline = await new PipelineService().load('chart/forge/pipeline.yaml');
      const other: ServedForge = await serve(chart);
      const ticket: Ticket = await forge.createTicketOf(admin);

      // NOTE: a copy with another model, which no API can write, so the answer can only be the chart's
      await DB.setTicketPipeline(
        ticket.id,
        pipelineWith({ planner: { model: 'claude-opus-5-5' } }),
      );

      const answer: Answer = await instructionsOf(ticket, other);

      await other.stop();

      const medium: Partial<PipelineAgent> = { effort: 'medium' };
      const expected: Answer = given(ticket, {
        planner: medium,
        dod_scope_checker: medium,
        cost_estimator: medium,
      });

      expect(answer).toEqual(expected);
    });

    it('should never ask the gateway, nor to start or to read the pipeline', async function () {
      gateway.isDown = true;

      const started: ServedForge = await serve();
      const ticket: Ticket = await forge.createTicketOf(admin);
      const read: Answer = await started.get('v1/pipeline', admin.headers);
      const answer: Answer = await instructionsOf(ticket, started);

      await started.stop();

      expect(read).toEqual({ status: HttpStatusCodes.OK, body: pipeline });
      expect(answer).toEqual(given(ticket, {}));
      expect(gateway.requests).toEqual([]);
    });

    it.each([
      { model: 'bedrock/claude-opus-5-6', payer: 'gateway' },
      { model: 'claude-sonnet-5-6', payer: 'plan' },
    ])('should have $payer pay for a run on the saved $model', async function ({ model, payer }) {
      signIn.AI_CREDENTIALS_KEY = 'a1'.repeat(32);

      const person: SignedIn = await forge.signInWithPlan();

      await save('planner', { model });

      const { runs }: Ticket = await forge.createTicketOf(person);

      expect(runs.map(({ paid_by }) => paid_by)).toEqual([payer]);
    });
  });
});
