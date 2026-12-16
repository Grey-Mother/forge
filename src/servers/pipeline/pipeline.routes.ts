import { PipelineController } from './pipeline.controller';
import { validate } from '../../middlewares/swagger';
import { PipelineService } from './pipeline.service';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function pipelineRouter(pipelineService: PipelineService): Middleware {
  const router: Router = new Router({ prefix: '/v1/pipeline' });
  const pipelineController: PipelineController = new PipelineController(pipelineService);

  router.get('/', validate, (ctx: Context): void => pipelineController.getPipeline(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
