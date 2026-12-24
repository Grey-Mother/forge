import { AiCredentialsController } from './ai-credentials.controller';
import { AiCredentialsService } from './ai-credentials.service';
import { paginate } from '../../middlewares/paginate';
import { validate } from '../../middlewares/swagger';
import { allow } from '../../middlewares/allow';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function aiCredentialsRouter(aiCredentialsService: AiCredentialsService): Middleware {
  const router: Router = new Router({ prefix: '/v1/users' });
  const controller: AiCredentialsController = new AiCredentialsController(aiCredentialsService);

  // NOTE: no role check: everyone signed in manages their own; first, as /:id/ matches /me/ too
  router.get('/me/ai-credentials', validate, paginate, (ctx: Context): Promise<void> =>
    controller.listOwn(ctx),
  );

  router.put('/me/ai-credentials/:provider', validate, (ctx: Context): Promise<void> =>
    controller.save(ctx),
  );

  router.delete('/me/ai-credentials/:provider', validate, (ctx: Context): Promise<void> =>
    controller.removeOwn(ctx),
  );

  router.delete(
    '/:id/ai-credentials/:provider',
    allow('users:manage'),
    validate,
    (ctx: Context): Promise<void> => controller.remove(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
