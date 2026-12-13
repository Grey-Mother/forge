import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import { TicketsModel } from '../tickets/tickets.model';
import { validate } from '../../middlewares/swagger';
import { GatesController } from './gates.controller';
import { GatesService } from './gates.service';
import { Context, Middleware } from 'koa';
import Router from '@koa/router';

export function gatesRouter(
  ticketsModel: TicketsModel,
  orchestrator: TicketsOrchestrator,
): Middleware {
  const router: Router = new Router({ prefix: '/v1/gates' });
  const gatesService: GatesService = new GatesService(ticketsModel);
  const gatesController: GatesController = new GatesController(gatesService, orchestrator);

  router.get('/:id', validate, (ctx: Context): Promise<void> => gatesController.getGateById(ctx));

  router.patch('/:id', validate, (ctx: Context): Promise<void> => gatesController.decideGate(ctx));

  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
