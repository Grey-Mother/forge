import { Postgres } from '../../integrations/postgres';
import { AppError } from '../../helpers/errors';
import HttpStatusCodes from 'http-status-codes';
import * as Types from './tickets.types';

export class TicketsModel {
  constructor(private readonly db: Postgres) {}

  // TODO: select from tickets by id and map the row (flat risk, epoch ms) to a Ticket
  async getById(_ticketId: string): Promise<Types.Ticket | undefined> {
    void this.db;

    throw new AppError(HttpStatusCodes.NOT_IMPLEMENTED, 'Get ticket is not implemented');
  }
}
