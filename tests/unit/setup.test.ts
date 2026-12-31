import { hasGateway, isPolled } from '../../src/helpers/setup';
import { vi } from 'vitest';

const env: Record<string, string | undefined> = vi.hoisted(() => ({}));

vi.mock('../../src/helpers/env', () => ({ env }));

describe('When reading how forge is set up', function () {
  it.each([
    { name: 'the gateway set', address: 'http://litellm.litellm.svc:4000/v1', expected: true },
    { name: 'an empty gateway', address: '', expected: false },
  ])('should tell with $name whether there is one', function ({ address, expected }) {
    env.LLM_BASE_URL = address;

    expect(hasGateway()).toBe(expected);
  });

  it.each([
    { queue: 'kafka', expected: false },
    { queue: 'poll', expected: true },
  ])('should tell with $queue whether the controller polls', function ({ queue, expected }) {
    env.RUN_QUEUE = queue;

    expect(isPolled()).toBe(expected);
  });
});
