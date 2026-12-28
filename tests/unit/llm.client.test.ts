import { toLlmError, LlmClient } from '../../src/integrations/llm/llm.client';
import { LlmModel } from '../../src/integrations/llm/llm.types';
import { LlmGatewayFake } from '../utils/models';
import { vi } from 'vitest';

const env: Record<string, string | number | undefined> = vi.hoisted(() => ({}));

vi.mock('../../src/helpers/env', () => ({ env }));
vi.mock('../../src/helpers/logger', () => ({ logger: { warn: vi.fn() } }));

describe('LlmClient', function () {
  const gateway: LlmGatewayFake = new LlmGatewayFake();
  const yes: { supported: boolean } = { supported: true };
  const no: { supported: boolean } = { supported: false };
  let url: string;

  async function failureOf(): Promise<string> {
    try {
      await new LlmClient().listModels();
    } catch (err) {
      const error: string = toLlmError(err);

      return error;
    }

    throw new Error('The list was read');
  }

  beforeAll(async function () {
    url = await gateway.start();
  });

  afterAll(async function () {
    await gateway.stop();
  });

  beforeEach(function () {
    gateway.reset();
    Object.assign(env, { LLM_BASE_URL: url, LLM_API_KEY: gateway.key, LLM_TIMEOUT: 2_000 });
  });

  it('should ask with its key, and answer the Claude models alone, sorted and without wildcards', async function () {
    gateway.list('gpt-5', 'claude-sonnet-5-6', 'claude-*', 'anthropic/*', 'claude-haiku-5-5');

    const models: LlmModel[] = await new LlmClient().listModels();

    expect(models).toEqual([{ id: 'claude-haiku-5-5' }, { id: 'claude-sonnet-5-6' }]);
    expect(gateway.requests).toEqual([
      { url: '/v1/models', authorization: `Bearer ${gateway.key}` },
    ]);
  });

  it.each([
    {
      name: 'the levels it declares',
      capabilities: {
        effort: { supported: true, low: yes, medium: yes, high: no, xhigh: yes, max: no },
      },
      efforts: ['low', 'medium', 'xhigh'],
    },
    {
      name: 'no xhigh when that is null',
      capabilities: {
        effort: { supported: true, low: yes, medium: yes, high: yes, xhigh: null, max: yes },
      },
      efforts: ['low', 'medium', 'high', 'max'],
    },
    { name: 'none when it supports none', capabilities: { effort: no }, efforts: [] },
    { name: 'nothing without capabilities', capabilities: undefined, efforts: undefined },
    { name: 'nothing for null', capabilities: null, efforts: undefined },
    { name: 'nothing without an effort', capabilities: { vision: yes }, efforts: undefined },
    {
      name: 'nothing for another shape',
      capabilities: { effort: ['low', 'high'] },
      efforts: undefined,
    },
  ])('should take from a model $name', async function ({ capabilities, efforts }) {
    gateway.body = { data: [{ id: 'claude-opus-5-6', capabilities }] };

    const models: LlmModel[] = await new LlmClient().listModels();

    expect(models).toEqual([{ id: 'claude-opus-5-6', efforts }]);
  });

  it('should answer an empty list as one', async function () {
    await expect(new LlmClient().listModels()).resolves.toEqual([]);
  });

  it.each([
    { name: 'a 401', change: { status: 401 }, error: 'The LLM gateway answered 401' },
    { name: 'a 500', change: { status: 500 }, error: 'The LLM gateway answered 500' },
    {
      name: 'a body without a list',
      change: { body: { models: [] } },
      error: 'The LLM gateway answered no model list',
    },
    {
      name: 'a body that is no object',
      change: { body: 'hello' },
      error: 'The LLM gateway answered no model list',
    },
    {
      name: 'a dropped connection',
      change: { isDown: true },
      error: 'The LLM gateway could not be reached (ECONNRESET)',
    },
    {
      name: 'an answer cut off in its body',
      change: { isCutOff: true },
      error: 'The LLM gateway could not be reached (ERR_BAD_RESPONSE)',
    },
  ])('should say what is wrong on $name', async function ({ change, error }) {
    Object.assign(gateway, change);

    await expect(failureOf()).resolves.toBe(error);
  });

  it.each([
    { name: 'never answers', isCutOff: false },
    { name: 'never ends its answer', isCutOff: true },
  ])('should say how long it waited for a gateway that $name', async function ({ isCutOff }) {
    env.LLM_TIMEOUT = 50;
    Object.assign(gateway, { isSilent: true, isCutOff });

    await expect(failureOf()).resolves.toBe('The LLM gateway did not answer in 50 ms');
  });

  it('should say that nothing listens at the address, without the address', async function () {
    env.LLM_BASE_URL = 'http://127.0.0.1:1/v1';

    await expect(failureOf()).resolves.toBe('The LLM gateway could not be reached (ECONNREFUSED)');
  });

  it('should not call the gateway without a key', async function () {
    env.LLM_API_KEY = undefined;

    await expect(failureOf()).resolves.toBe('LLM_API_KEY is not set');

    expect(gateway.requests).toEqual([]);
  });
});
