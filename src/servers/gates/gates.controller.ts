import { DecideGateInput, decideGateSchema } from '../tickets/tickets.types';
import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import HttpStatusCodes from 'http-status-codes';
import { GatesService } from './gates.service';
import { Context } from 'koa';

export class GatesController {
  constructor(
    private readonly gatesService: GatesService,
    private readonly orchestrator: TicketsOrchestrator,
  ) {}

  async getGateById(ctx: Context): Promise<void> {
    ctx.context.gate_id = ctx.params.id;

    ctx.body = await this.gatesService.getGateById(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async decideGate(ctx: Context): Promise<void> {
    const input: DecideGateInput = decideGateSchema.parse(ctx.request.body);

    ctx.context.gate_id = ctx.params.id;

    ctx.body = await this.orchestrator.decideGate(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }
}
