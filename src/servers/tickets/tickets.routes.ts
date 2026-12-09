import { TicketsOrchestrator } from './tickets.orchestrator';
import { bearerAuth } from '../../middlewares/bearer-auth';
import { TicketsController } from './tickets.controller';
import TicketById from '../../middlewares/ticket-by-id';
import { paginate } from '../../middlewares/paginate';
import { validate } from '../../middlewares/swagger';
import { TicketsService } from './tickets.service';
import { Context, Middleware, Next } from 'koa';
import { Runs } from '../../helpers/constants';
import { TicketsModel } from './tickets.model';
import { env } from '../../helpers/env';
import bodyParser from 'koa-bodyparser';
import Router from '@koa/router';

// NOTE: puts the ticket and run on the request context first, so even a rejected request's log has them
async function runContext(ctx: Context, next: Next): Promise<void> {
  ctx.context.ticket_id = ctx.params.id;
  ctx.context.run_id = ctx.params.run_id;

  await next();
}

export function ticketsRouter(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
  orchestrator: TicketsOrchestrator,
): Middleware {
  const router = new Router({ prefix: '/v1/tickets' });
  const ticketsController: TicketsController = new TicketsController(ticketsService, orchestrator);
  // NOTE: a run report is the agent's whole output document, so it may be up to 10mb; parsed only
  // once the token is checked
  const parseRunReport: Middleware = bodyParser({ jsonLimit: Runs.REPORT_BODY_LIMIT });
  const agentAuth: Middleware = bearerAuth(env.STATE_API_TOKEN);
  const ticketById: Middleware = TicketById(ticketsModel);
  const parseBody: Middleware = bodyParser();

  router.post('/', parseBody, validate, (ctx: Context): Promise<void> =>
    ticketsController.createTicket(ctx),
  );

  router.get('/', validate, paginate, (ctx: Context): Promise<void> =>
    ticketsController.listTickets(ctx),
  );

  router.get('/:id', validate, ticketById, async (ctx: Context): Promise<void> =>
    ticketsController.getTicketById(ctx),
  );

  router.delete('/:id', validate, (ctx: Context): Promise<void> =>
    ticketsController.deleteTicketById(ctx),
  );

  // NOTE: the agent pod's State API
  router.get(
    '/:id/runs/:run_id/input',
    runContext,
    agentAuth,
    validate,
    ticketById,
    (ctx: Context): Promise<void> => ticketsController.getRunInput(ctx),
  );

  router.patch(
    '/:id/runs/:run_id',
    runContext,
    agentAuth,
    parseRunReport,
    validate,
    (ctx: Context): Promise<void> => ticketsController.reportRun(ctx),
  );

  return router.routes() as Middleware;
}
