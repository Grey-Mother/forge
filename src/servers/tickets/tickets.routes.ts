import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { TicketsController } from './tickets.controller';
import TicketById from '../../middlewares/ticket-by-id';
import { paginate } from '../../middlewares/paginate';
import { validate } from '../../middlewares/swagger';
import { TicketsService } from './tickets.service';
import { TicketsModel } from './tickets.model';
import { Context, Middleware } from 'koa';
import Router from '@koa/router';

export function ticketsRouter(ticketsModel: TicketsModel, producer: KafkaProducer): Middleware {
  const router = new Router({ prefix: '/v1/tickets' });
  const ticketsService: TicketsService = new TicketsService(ticketsModel, producer);
  const ticketsController: TicketsController = new TicketsController(ticketsService);
  const ticketById: Middleware = TicketById(ticketsModel);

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

  return router.routes() as Middleware;
}
