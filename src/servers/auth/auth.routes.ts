import { validate } from '../../middlewares/swagger';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

// NOTE: mounted before identity: nobody here is signed in yet, or they are leaving
export function authRouter(authService: AuthService): Middleware {
  const router: Router = new Router({ prefix: '/v1/auth' });
  const authController: AuthController = new AuthController(authService);

  router.get('/login', (ctx: Context): Promise<void> => authController.login(ctx));

  router.get('/callback', (ctx: Context): Promise<void> => authController.callback(ctx));

  router.delete('/session', validate, (ctx: Context): Promise<void> => authController.logout(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
