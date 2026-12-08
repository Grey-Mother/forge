import { HealthController } from '../../src/servers/health/health.controller';
import { Pg } from '../../src/integrations/postgres';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';
import { vi } from 'vitest';

// The postgres client pulls in env.ts, which hard-exits when a var is missing (no .env in CI).
vi.mock('../../src/integrations/postgres', () => ({ Pg: { health: vi.fn() } }));

describe('When sending request to GET /health', function () {
  let healthController: HealthController;
  let ctx: Context;

  beforeAll(async () => {
    healthController = new HealthController();
  });

  /*
    ctx is a fresh empty object, not a real Koa context. The controller returns nothing and only
    writes ctx.status and ctx.body, so afterward ctx holds exactly those two keys. That lets
    toEqual (deep, exact comparison) assert the whole response and also fail if the controller
    writes anything unexpected. With a real Koa ctx (many extra keys), use toMatchObject instead.
   */
  beforeEach(async () => {
    ctx = {} as Context;
  });

  it('should return 200 with every dependency healthy', async function () {
    vi.mocked(Pg.health).mockResolvedValue(true);

    const expected = {
      status: HttpStatusCodes.OK,
      body: {
        status: 'ok',
        dependencies: [{ name: 'postgres', status: 'healthy' }],
      },
    };

    await healthController.getHealth(ctx);

    expect(ctx).toEqual(expected);
  });

  it('should return 500 degraded when postgres is unhealthy', async function () {
    vi.mocked(Pg.health).mockResolvedValue(false);

    await healthController.getHealth(ctx);

    expect(ctx).toEqual({
      status: HttpStatusCodes.INTERNAL_SERVER_ERROR,
      body: {
        status: 'degraded',
        dependencies: [{ name: 'postgres', status: 'unhealthy' }],
      },
    });
  });

  it('should return 500 degraded when the postgres check rejects', async function () {
    // allSettled reports the rejection as { status: 'rejected' }, which counts as unhealthy.
    const err: Error = new Error('connection refused');

    vi.mocked(Pg.health).mockRejectedValue(err);

    await healthController.getHealth(ctx);

    expect(ctx).toEqual({
      status: HttpStatusCodes.INTERNAL_SERVER_ERROR,
      body: {
        status: 'degraded',
        dependencies: [{ name: 'postgres', status: 'unhealthy' }],
      },
    });
  });
});
