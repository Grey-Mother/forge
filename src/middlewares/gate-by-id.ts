import { TicketsModel } from '../servers/tickets/tickets.model';
import { Gate } from '../servers/tickets/tickets.types';
import { NotFoundError } from '../helpers/errors';
import { Middleware, Context, Next } from 'koa';

declare module 'koa' {
  interface DefaultState {
    gate: Gate;
  }
}

export default function gateById(ticketsModel: TicketsModel): Middleware {
  return async (ctx: Context, next: Next): Promise<void> => {
    const gateId: string = ctx.params.id;
    const gate: Gate | undefined = await ticketsModel.getGate(gateId);

    if (!gate) throw new NotFoundError(`Gate '${gateId}' does not exist`);

    ctx.state.gate = gate;

    await next();
  };
}
