import { TicketsModel } from '../tickets/tickets.model';
import { NotFoundError } from '../../helpers/errors';
import { Gate } from '../tickets/tickets.types';
import { Context } from 'koa';

export class GatesService {
  constructor(private readonly ticketsModel: TicketsModel) {}

  async getGateById(ctx: Context): Promise<Gate> {
    const gateId: string = ctx.params.id;
    const gate: Gate | undefined = await this.ticketsModel.getGate(gateId);

    if (!gate) throw new NotFoundError(`Gate '${gateId}' does not exist`);

    return gate;
  }
}
