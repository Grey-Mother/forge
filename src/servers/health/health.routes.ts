import { HealthController } from './health.controller';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function healthRouter(): Middleware {
  const router: Router = new Router();
  const healthController: HealthController = new HealthController();

  router.get('/health', (ctx: Context): Promise<void> => healthController.getHealth(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
