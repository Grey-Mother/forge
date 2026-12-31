import { DotenvConfigOutput } from 'dotenv';
import { Mock, vi } from 'vitest';

const { config }: { config: Mock } = vi.hoisted(() => ({ config: vi.fn() }));

vi.mock('dotenv', (): object => ({ default: { config } }));

describe('The setup file of an integration test worker', function () {
  const loaded: DotenvConfigOutput = { parsed: {} };

  let missing: DotenvConfigOutput;

  async function loadWorkerEnv(id: string): Promise<void> {
    vi.resetModules();
    vi.stubEnv('VITEST_POOL_ID', id);

    await vi.importActual('../utils/worker-env');
  }

  beforeEach(function () {
    missing = { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) };
  });

  afterEach(function () {
    config.mockReset();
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
    config.mockReturnValueOnce(loaded).mockReturnValueOnce(missing);

    await expect(loadWorkerEnv('1')).resolves.toBeUndefined();
  });

  it('should refuse a second worker without a file', async function () {
    config.mockReturnValueOnce(loaded).mockReturnValueOnce(missing);

    await expect(loadWorkerEnv('2')).rejects.toThrow(
      new Error('Worker 2 has no forge: .env.worker-2 is missing; rerun pnpm devstack', {
        cause: missing.error,
      }),
    );
  });
});
