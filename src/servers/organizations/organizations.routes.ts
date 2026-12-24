import { OrganizationsController } from './organizations.controller';
import { GitHubApps } from '../../integrations/github/github.apps';
import { validate } from '../../middlewares/swagger';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function organizationsRouter(github: GitHubApps): Middleware {
  const router: Router = new Router({ prefix: '/v1/organizations' });
  const organizationsController: OrganizationsController = new OrganizationsController(github);

  router.get('/', validate, (ctx: Context): void => organizationsController.listOrganizations(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
