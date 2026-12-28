import { PipelineController } from './pipeline.controller';
import { ModelsService } from '../models/models.service';
import { validate } from '../../middlewares/swagger';
import { allow } from '../../middlewares/allow';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function pipelineRouter(modelsService: ModelsService): Middleware {
  const router: Router = new Router({ prefix: '/v1/pipeline' });
  const pipelineController: PipelineController = new PipelineController(modelsService);

  router.get('/', validate, (ctx: Context): Promise<void> => pipelineController.getPipeline(ctx));

  router.put(
    '/agents/:name/settings',
    allow('models:manage'),
    validate,
    (ctx: Context): Promise<void> => pipelineController.saveSettings(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
