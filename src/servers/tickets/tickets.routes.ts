import { TicketsOrchestrator } from './tickets.orchestrator';
import { rejectedReportLogger } from '../../middlewares/rejected-report-logger';
import { bearerAuth } from '../../middlewares/bearer-auth';
import { TicketsController } from './tickets.controller';
import TicketById from '../../middlewares/ticket-by-id';
import { paginate } from '../../middlewares/paginate';
import { validate } from '../../middlewares/swagger';
import { TicketsService } from './tickets.service';
import { TicketsModel } from './tickets.model';
import { env } from '../../helpers/env';
import { Context, Middleware } from 'koa';
import Router from '@koa/router';

export function ticketsRouter(
  ticketsModel: TicketsModel,
  ticketsService: TicketsService,
  orchestrator: TicketsOrchestrator,
): Middleware {
  const router = new Router({ prefix: '/v1/tickets' });
  const ticketsController: TicketsController = new TicketsController(ticketsService, orchestrator);
  const ticketById: Middleware = TicketById(ticketsModel);
  const agentAuth: Middleware = bearerAuth(env.STATE_API_TOKEN);

  router.post('/', validate, (ctx: Context): Promise<void> => ticketsController.createTicket(ctx));

  router.get('/', validate, paginate, (ctx: Context): Promise<void> =>
    ticketsController.listTickets(ctx),
  );

  router.get('/:id', validate, ticketById, async (ctx: Context): Promise<void> =>
    ticketsController.getTicketById(ctx),
  );

  router.delete('/:id', validate, (ctx: Context): Promise<void> =>
    ticketsController.deleteTicketById(ctx),
  );

  // The agent pod's State API
  router.get(
    '/:id/runs/:run_id/input',
    agentAuth,
    validate,
    ticketById,
    (ctx: Context): Promise<void> => ticketsController.getRunInput(ctx),
  );

  router.patch(
    '/:id/runs/:run_id',
    agentAuth,
    rejectedReportLogger(),
    validate,
    ticketById,
    (ctx: Context): Promise<void> => ticketsController.reportRun(ctx),
  );

  return router.routes() as Middleware;
}
