import { BudgetController } from './budget.controller';
import { validate } from '../../middlewares/swagger';
import { BudgetService } from './budget.service';
import { Middleware, Context } from 'koa';
import Router from '@koa/router';

export function budgetRouter(budgetService: BudgetService): Middleware {
  const router: Router = new Router({ prefix: '/v1/budget' });
  const budgetController: BudgetController = new BudgetController(budgetService);

  router.get('/', validate, (ctx: Context): Promise<void> => budgetController.getBudget(ctx));

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
