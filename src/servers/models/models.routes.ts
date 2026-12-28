import { ModelsController } from './models.controller';
import { validate } from '../../middlewares/swagger';
import { ModelsService } from './models.service';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function modelsRouter(modelsService: ModelsService): Middleware {
  const router: Router = new Router({ prefix: '/v1/models' });
  const modelsController: ModelsController = new ModelsController(modelsService);

  router.get('/', validate, (ctx: Context): Promise<void> => modelsController.listModels(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
