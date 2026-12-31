import { controllerToken } from '../../middlewares/controller-token';
import { TicketsController } from './tickets.controller';
import TicketById from '../../middlewares/ticket-by-id';
import { paginate } from '../../middlewares/paginate';
import { validate } from '../../middlewares/swagger';
import { TicketsService } from './tickets.service';
import { allow } from '../../middlewares/allow';
import { Middleware, Context, Next } from 'koa';
import { TicketsModel } from './tickets.model';
import Router from '@koa/router';

// NOTE: puts the ticket and run on the request context first, so even a rejected request's log has them
async function context(ctx: Context, next: Next): Promise<void> {
  ctx.context.ticket_id = ctx.params.id;
  ctx.context.run_id = ctx.params.run_id;

  await next();
}

// NOTE: the agent pod's State API, which takes no session: forge-ui's proxy keeps browsers off it
export function agentRouter(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
): Middleware {
  const router: Router = new Router({ prefix: '/v1/tickets' });
  const ticketsController: TicketsController = new TicketsController(ticketsService);
  const ticketById: Middleware = TicketById(ticketsModel);

  router.get(
    '/:id/runs/:run_id/instructions',
    context,
    validate,
    ticketById,
    (ctx: Context): Promise<void> => ticketsController.getRunInstructions(ctx),
  );

  router.get(
    '/:id/runs/:run_id/ai-credentials/:provider',
    context,
    validate,
    (ctx: Context): Promise<void> => ticketsController.getRunAiCredential(ctx),
  );

  router.get('/:id/runs/:run_id/mcp-servers', context, validate, (ctx: Context): Promise<void> =>
    ticketsController.getRunMcpServers(ctx),
  );

  router.patch('/:id/runs/:run_id', context, validate, (ctx: Context): Promise<void> =>
    ticketsController.reportRun(ctx),
  );

  router.post('/:id/runs/:run_id/events', context, validate, (ctx: Context): Promise<void> =>
    ticketsController.saveRunEvents(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}

// NOTE: forge-controller's, which takes its own token and no session
export function controllerRouter(ticketsService: TicketsService): Middleware {
  const router: Router = new Router({ prefix: '/v1/controller' });
  const ticketsController: TicketsController = new TicketsController(ticketsService);

  router.get('/runs', controllerToken(), validate, (ctx: Context): Promise<void> =>
    ticketsController.listControllerRuns(ctx),
  );

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}

function addPlanCommentRoutes(
  router: Router,
  ticketsController: TicketsController,
  ticketById: Middleware,
): void {
  router.get('/:id/plan-comments', context, validate, ticketById, (ctx: Context): Promise<void> =>
    ticketsController.listPlanComments(ctx),
  );

  router.post(
    '/:id/plan-comments',
    context,
    allow('tickets:write'),
    validate,
    (ctx: Context): Promise<void> => ticketsController.createPlanComment(ctx),
  );

  router.patch(
    '/:id/plan-comments/:comment_id',
    context,
    allow('tickets:write'),
    validate,
    (ctx: Context): Promise<void> => ticketsController.updatePlanComment(ctx),
  );

  router.delete(
    '/:id/plan-comments/:comment_id',
    context,
    allow('tickets:write'),
    validate,
    (ctx: Context): Promise<void> => ticketsController.deletePlanComment(ctx),
  );
}

export function ticketsRouter(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
): Middleware {
  const router: Router = new Router({ prefix: '/v1/tickets' });
  const ticketsController: TicketsController = new TicketsController(ticketsService);
  const ticketById: Middleware = TicketById(ticketsModel);

  router.post('/', allow('tickets:write'), validate, (ctx: Context): Promise<void> =>
    ticketsController.createTicket(ctx),
  );

  router.get('/', validate, paginate, (ctx: Context): Promise<void> =>
    ticketsController.listTickets(ctx),
  );

  router.get('/:id', validate, ticketById, async (ctx: Context): Promise<void> =>
    ticketsController.getTicketById(ctx),
  );

  router.patch('/:id', context, allow('tickets:write'), validate, (ctx: Context): Promise<void> =>
    ticketsController.updateTicket(ctx),
  );

  router.delete('/:id', allow('tickets:delete'), validate, (ctx: Context): Promise<void> =>
    ticketsController.deleteTicketById(ctx),
  );

  router.post('/:id/artifacts', allow('artifacts:write'), validate, (ctx: Context): Promise<void> =>
    ticketsController.attachArtifact(ctx),
  );

  router.delete(
    '/:id/artifacts/:artifact_id',
    allow('artifacts:write'),
    validate,
    (ctx: Context): Promise<void> => ticketsController.detachArtifact(ctx),
  );

  router.get('/:id/runs', context, validate, ticketById, (ctx: Context): void =>
    ticketsController.listRuns(ctx),
  );

  router.get('/:id/runs/:run_id', context, validate, ticketById, (ctx: Context): Promise<void> =>
    ticketsController.getRun(ctx),
  );

  router.get('/:id/runs/:run_id/events', context, validate, (ctx: Context): Promise<void> =>
    ticketsController.getRunEvents(ctx),
  );

  addPlanCommentRoutes(router, ticketsController, ticketById);

  // NOTE: @koa/router's composed middleware type does not match koa's Middleware context
  // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
  const routes: Middleware = router.routes() as Middleware;

  return routes;
}
