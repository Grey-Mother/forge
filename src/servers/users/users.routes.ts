import { AiCredentialsService } from '../ai-credentials/ai-credentials.service';
import { paginate } from '../../middlewares/paginate';
import { UsersController } from './users.controller';
import { validate } from '../../middlewares/swagger';
import { allow } from '../../middlewares/allow';
import { UsersService } from './users.service';
import { UsersModel } from './users.model';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function usersRouter(
  usersModel: UsersModel,
  aiCredentialsService: AiCredentialsService,
): Middleware {
  const router: Router = new Router({ prefix: '/v1/users' });
  const usersService: UsersService = new UsersService(usersModel, aiCredentialsService);
  const usersController: UsersController = new UsersController(usersService);

  router.get('/', validate, paginate, (ctx: Context): Promise<void> =>
    usersController.listUsers(ctx),
  );

  router.get('/me', validate, (ctx: Context): void => usersController.getMe(ctx));

  // NOTE: no role check: everyone signed in may name themselves
  router.patch('/me', validate, (ctx: Context): Promise<void> => usersController.updateMe(ctx));

  router.post('/', allow('users:manage'), validate, (ctx: Context): Promise<void> =>
    usersController.inviteUser(ctx),
  );

  router.patch('/:id', allow('users:manage'), validate, (ctx: Context): Promise<void> =>
    usersController.updateUser(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
