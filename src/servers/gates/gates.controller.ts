import { decideGateSchema, DecideGateInput } from '../tickets/tickets.types';
import { TicketsService } from '../tickets/tickets.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class GatesController {
  constructor(private readonly ticketsService: TicketsService) {}

  getGateById(ctx: Context): void {
    ctx.body = ctx.state.gate;
    ctx.status = HttpStatusCodes.OK;
  }

  async decideGate(ctx: Context): Promise<void> {
    const input: DecideGateInput = decideGateSchema.parse(ctx.request.body);

    ctx.body = await this.ticketsService.decideGate(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }
}
