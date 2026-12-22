import { TicketsService } from '../tickets/tickets.service';
import { TicketsModel } from '../tickets/tickets.model';
import { validate } from '../../middlewares/swagger';
import { GatesController } from './gates.controller';
import GateById from '../../middlewares/gate-by-id';
import { allow } from '../../middlewares/allow';
import { Middleware, Context, Next } from 'koa';
import Router from '@koa/router';

// NOTE: puts the gate on the request context first, so even a rejected request's log has it
async function context(ctx: Context, next: Next): Promise<void> {
  ctx.context.gate_id = ctx.params.id;

  await next();
}

export function gatesRouter(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
): Middleware {
  const router: Router = new Router({ prefix: '/v1/gates' });
  const gatesController: GatesController = new GatesController(ticketsService);
  const gateById: Middleware = GateById(ticketsModel);

  router.get('/:id', context, validate, gateById, (ctx: Context): void =>
    gatesController.getGateById(ctx),
  );

  router.patch(
    '/:id',
    context,
    allow('gates:decide'),
    validate,
    gateById,
    (ctx: Context): Promise<void> => gatesController.decideGate(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
