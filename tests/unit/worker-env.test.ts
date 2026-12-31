import { DotenvConfigOutput } from 'dotenv';
import { Mock, vi } from 'vitest';

describe('The setup file of an integration test worker', function () {
  const config: Mock = vi.fn();
  const loaded: DotenvConfigOutput = { parsed: {} };

  let failure: NonNullable<DotenvConfigOutput['error']>;

  async function loadWorkerEnv(id: string): Promise<void> {
    vi.resetModules();
    vi.doMock('dotenv', (): object => ({ default: { config } }));
    vi.stubEnv('VITEST_POOL_ID', id);

    await vi.importActual('../utils/worker-env');
  }

  beforeEach(function () {
    const missing: Error = new Error('ENOENT');

    failure = Object.assign(missing, { code: 'ENOENT' as const });
  });

  afterEach(function () {
    config.mockReset();
    vi.doUnmock('dotenv');
    vi.unstubAllEnvs();
  });

  it("should load the worker's own file over .env, and both over the shell", async function () {
    config.mockReturnValue(loaded);

    await loadWorkerEnv('2');

    expect(config.mock.calls).toEqual([
      [{ path: '.env', quiet: true, override: true }],
      [{ path: '.env.worker-2', quiet: true, override: true }],
    ]);
  });

  it('should leave the first worker on .env when it has no file', async function () {
    config.mockReturnValueOnce(loaded).mockReturnValueOnce({ error: failure });

    const loading: Promise<void> = loadWorkerEnv('1');

    await expect(loading).resolves.toBeUndefined();
  });

  it('should refuse a second worker without a file', async function () {
    config.mockReturnValueOnce(loaded).mockReturnValueOnce({ error: failure });

    const message: string = 'Worker 2 has no forge: .env.worker-2 is missing; rerun pnpm devstack';
    const refusal: Error = new Error(message, { cause: failure });
    const loading: Promise<void> = loadWorkerEnv('2');

    await expect(loading).rejects.toThrow(refusal);
  });
});
