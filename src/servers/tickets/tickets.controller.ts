import { ListTicketsQuery, listTicketsQuerySchema } from './tickets.types';
import { CreateTicketInput, createTicketSchema } from './tickets.types';
import { TicketsService } from './tickets.service';
import { Common } from '../../helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class TicketsController {
  constructor(private readonly ticketsService: TicketsService) {}

  async createTicket(ctx: Context): Promise<void> {
    const input: CreateTicketInput = createTicketSchema.parse(ctx.request.body);

    ctx.body = await this.ticketsService.createTicket(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  async listTickets(ctx: Context): Promise<void> {
    const parsed: ListTicketsQuery = listTicketsQuerySchema.parse(ctx.query);
    const limit: number = Math.min(parsed.limit, Common.MAX_PAGE_SIZE);
    const query: ListTicketsQuery = { ...parsed, limit };

    ctx.body = await this.ticketsService.listTickets(query);
    ctx.status = HttpStatusCodes.OK;
  }

  getTicketById(ctx: Context): void {
    ctx.body = ctx.state.ticket;
    ctx.status = HttpStatusCodes.OK;
  }

  async deleteTicketById(ctx: Context): Promise<void> {
    ctx.context.ticket_id = ctx.params.id;

    await this.ticketsService.deleteTicketById(ctx.params.id);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
