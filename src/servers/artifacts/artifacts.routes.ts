import { ArtifactsController } from './artifacts.controller';
import ArtifactById from '../../middlewares/artifact-by-id';
import { ArtifactsService } from './artifacts.service';
import { paginate } from '../../middlewares/paginate';
import { validate } from '../../middlewares/swagger';
import { ArtifactsModel } from './artifacts.model';
import { allow } from '../../middlewares/allow';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function artifactsRouter(artifactsModel: ArtifactsModel): Middleware {
  const router: Router = new Router({ prefix: '/v1/artifacts' });
  const artifactsService: ArtifactsService = new ArtifactsService(artifactsModel);
  const artifactsController: ArtifactsController = new ArtifactsController(artifactsService);
  const artifactById: Middleware = ArtifactById(artifactsModel);

  router.post('/', allow('artifacts:write'), validate, (ctx: Context): Promise<void> =>
    artifactsController.createArtifact(ctx),
  );

  router.get('/', validate, paginate, (ctx: Context): Promise<void> =>
    artifactsController.listArtifacts(ctx),
  );

  router.get('/:id', validate, artifactById, (ctx: Context): Promise<void> =>
    artifactsController.getArtifactById(ctx),
  );

  router.patch('/:id', allow('artifacts:write'), validate, (ctx: Context): Promise<void> =>
    artifactsController.updateArtifact(ctx),
  );

  router.delete('/:id', allow('artifacts:delete'), validate, (ctx: Context): Promise<void> =>
    artifactsController.deleteArtifactById(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
