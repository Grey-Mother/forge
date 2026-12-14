import { TicketsModel } from '../servers/tickets/tickets.model';
import { Ticket } from '../servers/tickets/tickets.types';
import { NotFoundError } from '../helpers/errors';
import { Middleware, Context, Next } from 'koa';

declare module 'koa' {
  interface DefaultState {
    ticket: Ticket;
  }
}

export default function ticketById(ticketsModel: TicketsModel): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const ticketId: string = ctx.params.id;
    const ticket: Ticket | undefined = await ticketsModel.getById(ticketId);

    if (!ticket) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);

    // NOTE: on the request context, so every log of the request has the ticket
    ctx.context.ticket_id = ticketId;
    ctx.state.ticket = ticket;

    await next();
  };
}
