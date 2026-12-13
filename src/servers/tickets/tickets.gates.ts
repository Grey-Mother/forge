import { PipelineTicket, DecidedGate, DecideGateInput, Gate } from './tickets.types';
import { ConflictError, NotFoundError } from '../../helpers/errors';
import { GateDecidedInput, Applied } from './tickets.types';
import { RequestContext } from '../../middlewares/context';
import { apply, closeGate } from './tickets.pipeline';
import { Headers } from '../../helpers/constants';
import { TicketsMerges } from './tickets.merges';
import { TicketsModel } from './tickets.model';
import { Context } from 'koa';

export class TicketsGates {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly merges: TicketsMerges,
  ) {}

  /**
   * Decides an open gate and moves its ticket on, in one transaction under the ticket's lock, so the
   * gate closes with the move or not at all. Only the ticket's open gate can be decided: a gate
   * decided since, also by a request at the same time, is 409.
   */
  async decideGate(ctx: Context, input: DecideGateInput): Promise<Gate> {
    const context: RequestContext = ctx.context;
    const open: Gate = ctx.state.gate;
    const userId: string = ctx.get(Headers.X_USER_ID);

    const decided: DecidedGate = await this.ticketsModel.transaction(async (model) => {
      const ticket: PipelineTicket = await this.lockGateTicket(model, open);
      const gate: Gate = await closeGate(model, open.id, input, userId);
      const decision: GateDecidedInput = {
        type: 'gate_decided',
        kind: gate.kind,
        decision: input.status,
      };

      const applied: Applied = await apply(model, context, ticket, decision);

      return { gate, applied };
    });

    await this.merges.afterCommit(context, decided.applied);

    return decided.gate;
  }

  // NOTE: the gate's ticket, locked, while the gate is still the one it waits at
  private async lockGateTicket(
    model: TicketsModel,
    { id: gateId, ticket_id }: Gate,
  ): Promise<PipelineTicket> {
    const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticket_id, false);

    // NOTE: the ticket was deleted since the gate was read, and its gates with it
    if (!ticket) throw new NotFoundError(`Gate '${gateId}' does not exist`);

    if (!this.isOpenGate(ticket, gateId))
      throw new ConflictError(`Gate '${gateId}' was already decided`);

    return ticket;
  }

  private isOpenGate(ticket: PipelineTicket, gateId: string): boolean {
    const openGate: boolean = ticket.gate?.id === gateId;

    return openGate;
  }
}
