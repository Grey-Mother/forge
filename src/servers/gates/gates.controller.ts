import { DecideGateInput, decideGateSchema } from '../tickets/tickets.types';
import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class GatesController {
  constructor(private readonly orchestrator: TicketsOrchestrator) {}

  getGateById(ctx: Context): void {
    ctx.body = ctx.state.gate;
    ctx.status = HttpStatusCodes.OK;
  }

  async decideGate(ctx: Context): Promise<void> {
    const input: DecideGateInput = decideGateSchema.parse(ctx.request.body);

    ctx.body = await this.orchestrator.decideGate(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }
}
