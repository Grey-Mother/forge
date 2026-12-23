import { TokensController } from './tokens.controller';
import { validate } from '../../middlewares/swagger';
import { TokensService } from './tokens.service';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

// NOTE: no role check: everyone signed in manages their own tokens, which never do more than they can
export function tokensRouter(tokensService: TokensService): Middleware {
  const router: Router = new Router({ prefix: '/v1/users/me/tokens' });
  const tokensController: TokensController = new TokensController(tokensService);

  router.post('/', validate, (ctx: Context): Promise<void> => tokensController.createToken(ctx));

  router.get('/', validate, (ctx: Context): Promise<void> => tokensController.listTokens(ctx));

  router.delete('/:id', validate, (ctx: Context): Promise<void> =>
    tokensController.revokeToken(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
