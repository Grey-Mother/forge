import { StatsController } from './stats.controller';
import { validate } from '../../middlewares/swagger';
import { StatsService } from './stats.service';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function statsRouter(statsService: StatsService): Middleware {
  const router: Router = new Router({ prefix: '/v1/stats' });
  const statsController: StatsController = new StatsController(statsService);

  router.get('/', validate, (ctx: Context): Promise<void> => statsController.getStats(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
