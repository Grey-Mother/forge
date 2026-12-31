import { PipelineAgent, PipelineStation } from '../../src/servers/pipeline/pipeline.types';
import { buildPipelineAgent, buildPipelineCheck, buildPipeline } from '../utils/builders';
import { AgentSettings, ModelList, Effort } from '../../src/servers/models/models.types';
import { ModelsService } from '../../src/servers/models/models.service';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { ModelsModel } from '../../src/servers/models/models.model';
import { LlmClient } from '../../src/integrations/llm/llm.client';
import { BadRequestError } from '../../src/helpers/errors';
import { logger } from '../../src/helpers/logger';
import { LlmGatewayFake } from '../utils/models';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

const env: Record<string, string | number | undefined> = vi.hoisted(() => ({}));

vi.mock('../../src/helpers/env', () => ({ env }));
vi.mock('../../src/helpers/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

describe('ModelsService', function () {
  const gateway: LlmGatewayFake = new LlmGatewayFake();
  const model: Record<'transaction' | 'list' | 'save' | 'get', Mock> = {
    transaction: vi.fn(),
    list: vi.fn(),
    save: vi.fn(),
    get: vi.fn(),
  };

  const all: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
  const now: number = Date.parse('2026-12-28T10:00:00.000Z');

  function serviceOn(pipeline: Pipeline = buildPipeline()): ModelsService {
    const service: ModelsService = new ModelsService(
      model as unknown as ModelsModel,
      new LlmClient(),
      pipeline,
    );

    return service;
  }

  beforeAll(async function () {
    Object.assign(env, {
      LLM_BASE_URL: await gateway.start(),
      LLM_API_KEY: gateway.key,
      LLM_TIMEOUT: 2_000,
    });
  });

  afterAll(async function () {
    await gateway.stop();
  });

  beforeEach(function () {
    vi.resetAllMocks();
    gateway.reset();
    model.list.mockResolvedValue([]);
    // NOTE: the clock alone, as the gateway is asked over real sockets
    vi.useFakeTimers({ toFake: ['Date'], now });
  });

  afterEach(function () {
    vi.useRealTimers();
  });

  describe('When listing the models', function () {
    it('should answer the list with the levels of each model and when it was read', async function () {
      gateway.list('claude-sonnet-5-6', 'claude-haiku-4-5');

      const list: ModelList = await serviceOn().listModels();

      expect(list).toEqual({
        metadata: { source: 'gateway', available: true, fetched: '2026-12-28T10:00:00.000Z' },
        data: [
          { id: 'claude-haiku-4-5', efforts: [] },
          { id: 'claude-sonnet-5-6', efforts: all },
        ],
      });
    });

    it.each<{ id: string; efforts: Effort[] }>([
      { id: 'claude-instant-1.2', efforts: [] },
      { id: 'claude-2.1', efforts: [] },
      { id: 'claude-3-5-sonnet-20241022', efforts: [] },
      { id: 'claude-3-7-sonnet', efforts: [] },
      { id: 'claude-opus-4-20250514', efforts: [] },
      { id: 'claude-sonnet-4', efforts: [] },
      { id: 'claude-opus-4-1', efforts: [] },
      { id: 'claude-opus-4-1-20250805', efforts: [] },
      { id: 'claude-sonnet-4-5', efforts: [] },
      { id: 'claude-sonnet-4-5-20250929', efforts: [] },
      { id: 'claude-haiku-4-5', efforts: [] },
      { id: 'claude-opus-4-5', efforts: ['low', 'medium', 'high'] },
      { id: 'claude-opus-4-5-20251101', efforts: ['low', 'medium', 'high'] },
      { id: 'claude-opus-4-6', efforts: ['low', 'medium', 'high', 'max'] },
      { id: 'claude-sonnet-4-6', efforts: ['low', 'medium', 'high', 'max'] },
      { id: 'bedrock/us.anthropic.claude-sonnet-4.6', efforts: ['low', 'medium', 'high', 'max'] },
      { id: 'claude-opus-4-7', efforts: all },
      { id: 'claude-opus-4-8', efforts: all },
      { id: 'claude-opus-4.8', efforts: all },
      { id: 'claude-opus-5', efforts: all },
      { id: 'claude-opus-5-6', efforts: all },
      { id: 'claude-sonnet-5', efforts: all },
      { id: 'claude-sonnet-5-6-20261201', efforts: all },
      { id: 'claude-haiku-5-5', efforts: all },
      { id: 'claude-fable-5-1', efforts: all },
      { id: 'claude-mythos-5-2', efforts: all },
      { id: 'claude-unknown-9', efforts: [] },
    ])('should give $id the levels $efforts', async function ({ id, efforts }) {
      gateway.list(id);

      const { data }: ModelList = await serviceOn().listModels();

      expect(data).toEqual([{ id, efforts }]);
    });

    it('should let the levels the gateway declares win over the table', async function () {
      gateway.body = {
        data: [{ id: 'claude-opus-5-6', capabilities: { effort: { supported: false } } }],
      };

      const { data }: ModelList = await serviceOn().listModels();

      expect(data).toEqual([{ id: 'claude-opus-5-6', efforts: [] }]);
    });

    it('should ask once in a minute, and show a new model after it', async function () {
      const service: ModelsService = serviceOn();

      gateway.list('claude-opus-5-5');
      await service.listModels();
      gateway.list('claude-opus-5-5', 'claude-opus-5-6');
      vi.setSystemTime(now + 59_999);

      const cached: ModelList = await service.listModels();
      const askedInMinute: number = gateway.requests.length;

      vi.setSystemTime(now + 60_000);

      const renewed: ModelList = await service.listModels();

      expect(cached.data.map(({ id }) => id)).toEqual(['claude-opus-5-5']);
      expect(askedInMinute).toBe(1);
      expect(renewed.data.map(({ id }) => id)).toEqual(['claude-opus-5-5', 'claude-opus-5-6']);
      expect(renewed.metadata.fetched).toBe('2026-12-28T10:01:00.000Z');
    });

    it('should ask once for callers at the same time', async function () {
      const service: ModelsService = serviceOn();

      gateway.list('claude-opus-5-6');

      const lists: ModelList[] = await Promise.all(
        Array.from({ length: 5 }, () => service.listModels()),
      );

      expect(gateway.requests).toHaveLength(1);
      expect(lists).toEqual(Array.from({ length: 5 }, () => lists[0]));
      expect(lists[0].data).toHaveLength(1);
    });

    it('should answer an empty list as available', async function () {
      const list: ModelList = await serviceOn().listModels();

      expect(list).toEqual({
        metadata: { source: 'gateway', available: true, fetched: '2026-12-28T10:00:00.000Z' },
        data: [],
      });
    });

    it('should say why there is no list, and never log or answer the key', async function () {
      gateway.status = 401;

      const list: ModelList = await serviceOn().listModels();
      const error: string = 'The LLM gateway answered 401';
      const logged: string = JSON.stringify(vi.mocked(logger.warn).mock.calls);

      expect(list).toEqual({ metadata: { source: 'gateway', available: false, error }, data: [] });
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { error },
        'Failed to fetch the list of models of the LLM gateway',
      );

      expect(logged).not.toContain(gateway.key);
    });

    it('should keep the last good list through a failure, and try again at the next call', async function () {
      const service: ModelsService = serviceOn();

      gateway.list('claude-opus-5-5');

      const good: ModelList = await service.listModels();

      vi.setSystemTime(now + 60_000);
      gateway.status = 500;

      const failed: ModelList = await service.listModels();

      gateway.status = 200;

      const recovered: ModelList = await service.listModels();

      expect(failed).toEqual({
        metadata: { ...good.metadata, available: false, error: 'The LLM gateway answered 500' },
        data: good.data,
      });

      expect(recovered).toEqual({
        metadata: { source: 'gateway', available: true, fetched: '2026-12-28T10:01:00.000Z' },
        data: good.data,
      });
    });
  });

  describe('When there is no gateway', function () {
    const builtIn: string[] = [
      'claude-fable-5-2',
      'claude-haiku-5-5',
      'claude-opus-5-5',
      'claude-opus-5-6',
      'claude-sonnet-5-5',
      'claude-sonnet-5-6',
    ];

    const ctx: Context = { state: { user: { email: 'maya@example.com' } } } as unknown as Context;
    const pipeline: Pipeline = buildPipeline({
      stations: [{ key: 'plan', max_rounds: 1, work: buildPipelineAgent('planner') }],
    });

    let service: ModelsService;

    beforeEach(function () {
      model.transaction.mockImplementation((work) => work(model));
      model.save.mockImplementation(async ({ agent, ...values }) => ({ name: agent, ...values }));
      service = new ModelsService(model as unknown as ModelsModel, undefined, pipeline);
    });

    it('should answer the built-in list, however long ago forge started', async function () {
      vi.setSystemTime(now + 86_400_000);

      const list: ModelList = await service.listModels();

      expect(list).toEqual({
        metadata: { source: 'builtin', available: true },
        data: builtIn.map((id) => ({ id, efforts: all })),
      });

      expect(gateway.requests).toEqual([]);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('should save a listed model with an effort', async function () {
      const saved: AgentSettings = await service.saveSettings(ctx, 'planner', {
        model: 'claude-fable-5-2',
        effort: 'max',
      });

      expect(saved).toEqual({
        name: 'planner',
        model: 'claude-fable-5-2',
        effort: 'max',
        modified: now,
        modified_by: 'maya@example.com',
      });
    });

    it('should refuse a model that is not listed', async function () {
      const error: BadRequestError = new BadRequestError(
        `Model 'claude-opus-4-5' is not available. Use one of: ${builtIn.join(', ')}`,
      );

      const saving: Promise<AgentSettings> = service.saveSettings(ctx, 'planner', {
        model: 'claude-opus-4-5',
      });

      await expect(saving).rejects.toThrow(error);
      expect(model.save).not.toHaveBeenCalled();
    });
  });

  describe("When resolving an agent's model and effort", function () {
    type Values = Partial<PipelineAgent>;

    interface Row {
      name: string;
      file: Values;
      saved?: Omit<AgentSettings, 'name'>;
      expected: Values;
    }

    // NOTE: a pipeline whose planner has these values, resolved as the file's
    function pipelineWith(values: Values): Pipeline {
      const pipeline: Pipeline = buildPipeline({
        stations: [{ key: 'plan', max_rounds: 1, work: buildPipelineAgent('planner', values) }],
      });

      return pipeline;
    }

    it.each<Row>([
      { name: 'none without any', file: {}, expected: {} },
      {
        name: "the default's",
        file: {
          model: 'claude-opus-5-6',
          model_from: 'default',
          effort: 'high',
          effort_from: 'default',
        },
        expected: {
          model: 'claude-opus-5-6',
          model_from: 'default',
          effort: 'high',
          effort_from: 'default',
        },
      },
      {
        name: 'a saved model over the file, with the inherited effort',
        file: {
          model: 'claude-opus-5-6',
          model_from: 'agent',
          effort: 'high',
          effort_from: 'default',
        },
        saved: { model: 'claude-sonnet-5-6' },
        expected: {
          model: 'claude-sonnet-5-6',
          model_from: 'agent',
          effort: 'high',
          effort_from: 'default',
        },
      },
      {
        name: 'a saved effort over the file, with the inherited model',
        file: {
          model: 'claude-opus-5-6',
          model_from: 'default',
          effort: 'high',
          effort_from: 'default',
        },
        saved: { effort: 'low' },
        expected: {
          model: 'claude-opus-5-6',
          model_from: 'default',
          effort: 'low',
          effort_from: 'agent',
        },
      },
      {
        name: 'no inherited effort the saved model does not support',
        file: { effort: 'max', effort_from: 'default' },
        saved: { model: 'claude-opus-4-5' },
        expected: { model: 'claude-opus-4-5', model_from: 'agent' },
      },
      {
        name: 'no saved effort the inherited model does not support',
        file: { model: 'claude-haiku-4-5', model_from: 'default' },
        saved: { effort: 'low' },
        expected: { model: 'claude-haiku-4-5', model_from: 'default' },
      },
      {
        name: 'no effort without a model',
        file: { effort: 'high', effort_from: 'agent' },
        expected: {},
      },
      {
        name: 'a pair saved together as it is, with no list in memory',
        file: {},
        saved: { model: 'claude-unknown-9', effort: 'xhigh' },
        expected: {
          model: 'claude-unknown-9',
          model_from: 'agent',
          effort: 'xhigh',
          effort_from: 'agent',
        },
      },
    ])('should give $name', async function ({ file, saved, expected }) {
      const pipeline: Pipeline = pipelineWith(file);

      model.list.mockResolvedValue(saved ? [{ name: 'planner', ...saved }] : []);

      const resolved: Pipeline = await serviceOn(pipeline).getPipeline();

      expect(resolved).toStrictEqual({
        ...pipeline,
        stations: [
          { key: 'plan', max_rounds: 1, work: { ...buildPipelineAgent('planner'), ...expected } },
        ],
      });

      expect(gateway.requests).toEqual([]);
    });

    it.each<{ effort: Effort; expected: Values }>([
      { effort: 'low', expected: { effort: 'low', effort_from: 'default' } },
      { effort: 'high', expected: {} },
    ])(
      'should keep an inherited $effort only when the gateway declares it',
      async function ({ effort, expected }) {
        const byDefault: Values = { model: 'claude-opus-5-6', model_from: 'default' };
        const service: ModelsService = serviceOn(
          pipelineWith({ ...byDefault, effort, effort_from: 'default' }),
        );

        gateway.declare('claude-opus-5-6', ['low', 'medium']);
        await service.listModels();

        const { stations }: Pipeline = await service.getPipeline();

        expect(stations[0].work).toStrictEqual({
          ...buildPipelineAgent('planner'),
          ...byDefault,
          ...expected,
        });
      },
    );

    it("should take today's values for a ticket's copy, and the copy's for an agent the loaded pipeline no longer has", function () {
      const loaded: Pipeline = pipelineWith({ model: 'claude-opus-5-6', model_from: 'default' });
      const copy: PipelineStation = {
        key: 'plan',
        max_rounds: 1,
        work: buildPipelineAgent('planner', { model: 'claude-opus-5-5', system_prompt: 'Old.' }),
        checks: [{ ...buildPipelineCheck('retired', false), model: 'claude-sonnet-5-5' }],
      };

      const station: PipelineStation = serviceOn(loaded).resolveStation(copy, []);

      expect(station).toMatchObject({
        work: { model: 'claude-opus-5-6', system_prompt: 'Old.' },
        checks: [{ name: 'retired', model: 'claude-sonnet-5-5', enabled: false }],
      });
    });
  });
});
