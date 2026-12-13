import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import { TicketsModel } from '../tickets/tickets.model';
import GateById from '../../middlewares/gate-by-id';
import { validate } from '../../middlewares/swagger';
import { GatesController } from './gates.controller';
import { Context, Middleware, Next } from 'koa';
import Router from '@koa/router';

// NOTE: puts the gate on the request context first, so even a rejected request's log has it
async function context(ctx: Context, next: Next): Promise<void> {
  ctx.context.gate_id = ctx.params.id;

  await next();
}

export function gatesRouter(
  ticketsModel: TicketsModel,
  orchestrator: TicketsOrchestrator,
): Middleware {
  const router: Router = new Router({ prefix: '/v1/gates' });
  const gatesController: GatesController = new GatesController(orchestrator);
  const gateById: Middleware = GateById(ticketsModel);

  router.get('/:id', context, validate, gateById, (ctx: Context): void =>
    gatesController.getGateById(ctx),
  );

  router.patch('/:id', context, validate, gateById, (ctx: Context): Promise<void> =>
    gatesController.decideGate(ctx),
  );

  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
