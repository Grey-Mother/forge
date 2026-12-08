import { CreateTicketInput, Ticket } from './tickets.types';
import { AppError } from '../../helpers/errors';
import HttpStatusCodes from 'http-status-codes';
import { TicketsModel } from './tickets.model';
import { Context } from 'koa';

export class TicketsService {
  constructor(private readonly ticketsModel: TicketsModel) {}

  // TODO: run the intake gate (422 with a missing list), take the key from the project counter, insert as ready
  async createTicket(_ctx: Context, _input: CreateTicketInput): Promise<Ticket> {
    void this.ticketsModel;

    throw new AppError(HttpStatusCodes.NOT_IMPLEMENTED, 'Create ticket is not implemented');
  }
}
