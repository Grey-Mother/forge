import { ArtifactsController } from './artifacts.controller';
import { ArtifactsService } from './artifacts.service';
import { paginate } from '../../middlewares/paginate';
import { validate } from '../../middlewares/swagger';
import { ArtifactsModel } from './artifacts.model';
import { Context, Middleware } from 'koa';
import bodyParser from 'koa-bodyparser';
import Router from '@koa/router';

export function artifactsRouter(artifactsModel: ArtifactsModel): Middleware {
  const router: Router = new Router({ prefix: '/v1/artifacts' });
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  const artifactsController: ArtifactsController = new ArtifactsController(artifactsService);
  const parseBody: Middleware = bodyParser();

  router.post('/', parseBody, validate, (ctx: Context): Promise<void> =>
    artifactsController.createArtifact(ctx),
  );

  router.get('/', validate, paginate, (ctx: Context): Promise<void> =>
    artifactsController.listArtifacts(ctx),
  );

  router.get('/:id', validate, (ctx: Context): Promise<void> =>
    artifactsController.getArtifactById(ctx),
  );

  router.delete('/:id', validate, (ctx: Context): Promise<void> =>
    artifactsController.deleteArtifactById(ctx),
  );

  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
