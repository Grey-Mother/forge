import { validate } from '../../middlewares/swagger';
import { OauthController } from './oauth.controller';
import { Oauth } from '../../helpers/constants';
import { OauthService } from './oauth.service';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

// NOTE: before identity, as nobody is known yet, and before the body parser, as the library reads its bodies itself
export function oauthRouter(oauthService: OauthService): Middleware {
  const router: Router = new Router();
  const oauthController: OauthController = new OauthController(oauthService);
  const serve: (ctx: Context) => Promise<void> = (ctx) => oauthController.serve(ctx);

  router.get(Oauth.RESOURCE_PATH, (ctx: Context): void => oauthController.getMetadata(ctx));
  router.get(Oauth.SERVER_PATH, serve);
  router.get(Oauth.JWKS_PATH, serve);
  router.get(Oauth.AUTHORIZE_PATH, (ctx: Context): Promise<void> => oauthController.authorize(ctx));
  router.get(Oauth.RESUME_PATH, (ctx: Context): Promise<void> => oauthController.resume(ctx));
  router.post(Oauth.TOKEN_PATH, serve);
  router.post(Oauth.REVOKE_PATH, serve);

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}

// NOTE: forge-ui's consent page, for a signed-in person
export function interactionsRouter(oauthService: OauthService): Middleware {
  const router: Router = new Router({ prefix: '/v1/oauth/interactions' });
  const oauthController: OauthController = new OauthController(oauthService);

  router.get('/:uid', validate, (ctx: Context): Promise<void> =>
    oauthController.getInteraction(ctx),
  );

  router.post('/:uid', validate, (ctx: Context): Promise<void> =>
    oauthController.answerInteraction(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
