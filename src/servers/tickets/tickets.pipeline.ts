import { PipelineAction, PipelineInput, PipelineState, PipelineTicket } from './tickets.types';
import { RequestedRun, Run, DecideGateInput, Gate, Applied, Ticket } from './tickets.types';
import { LogFields, Transition, LoggedTicket } from './tickets.types';
import { RequestContext } from '../../middlewares/context';
import { ConflictError } from '../../helpers/errors';
import { transition } from './tickets.transition';
import { Runs } from '../../helpers/constants';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';

// NOTE: one move of a locked ticket: asks `transition` for the next step and writes its rows

export async function apply(
  model: TicketsModel,
  context: RequestContext,
  ticket: PipelineTicket,
  input: PipelineInput,
  reason?: string,
): Promise<Applied> {
  const state: PipelineState = toState(ticket);
  const next: Transition | undefined = transition(state, input);
  const log = {
    ...logFields(context, ticket),
    reason: reason?.slice(0, Runs.LOGGED_REASON_LENGTH),
  };

  if (!next) return refuse(log, ticket, state, input);

  const requested: RequestedRun[] = await performAll(model, ticket, next.actions);
  const runs: Run[] = [...ticket.stations, ...requested];
  const updated: Ticket = await model.updateState(ticket.id, next.state, runs);

  logMove(log, ticket, next);

  return { ticket: updated, requested, actions: next.actions };
}

export function toState(ticket: PipelineTicket): PipelineState {
  const state: PipelineState = {
    status: ticket.status,
    station: ticket.station,
    ...(ticket.risk && { risk: ticket.risk.level }),
  };

  return state;
}

function refuse(
  log: object,
  ticket: PipelineTicket,
  state: PipelineState,
  input: PipelineInput,
): never {
  logger.warn({ ...log, state, input }, 'Refused an input that does not fit');

  throw new ConflictError(
    `Ticket '${ticket.id}' is ${ticket.status} at ${ticket.station}; it cannot take ${input.type}`,
  );
}

// NOTE: answers the runs the actions requested
async function performAll(
  model: TicketsModel,
  ticket: PipelineTicket,
  actions: readonly PipelineAction[],
): Promise<RequestedRun[]> {
  const requested: RequestedRun[] = [];

  // NOTE: sequential on purpose: the rows are written on the transaction's one connection
  for (const action of actions) {
    const run: RequestedRun | undefined = await perform(model, ticket, action);

    if (run) requested.push(run);
  }

  return requested;
}

// NOTE: answers the run an action requested, if it requested one
async function perform(
  model: TicketsModel,
  ticket: PipelineTicket,
  action: PipelineAction,
): Promise<RequestedRun | undefined> {
  switch (action.type) {
    case 'request_run': {
      const { station } = action;
      const attempt: number = nextAttempt(ticket.stations, station);
      const run: Run = await model.createRun(ticket.id, station, attempt);
      const requested: RequestedRun = { ...run, name: station };

      return requested;
    }
    case 'open_gate':
      await model.createGate(ticket.id, action.kind);

      return undefined;
    // NOTE: both call GitHub, so they run after the commit (afterCommit)
    case 'merge':
    case 'close_pull_requests':
      return undefined;
    default: {
      const unhandled: never = action;

      return unhandled;
    }
  }
}

function nextAttempt(runs: Run[], station: RequestedRun['name']): number {
  const attempts: number[] = runs.filter(({ name }) => name === station).map((r) => r.attempt);
  const attempt: number = Math.max(0, ...attempts) + 1;

  return attempt;
}

function logMove(log: object, ticket: PipelineTicket, next: Transition): void {
  const { status, station } = next.state;
  const moved = {
    ...log,
    from: { status: ticket.status, station: ticket.station },
    to: { status, station },
    actions: next.actions,
  };
  const opensGate: boolean = next.actions.some(({ type }) => type === 'open_gate');
  const failed: boolean = status === 'failed';
  const waitsWithoutGate: boolean = status === 'waiting' && !opensGate;
  const needsPerson: boolean = failed || waitsWithoutGate;

  if (needsPerson) {
    logger.warn(moved, 'Ticket needs a person');
  } else {
    logger.info(moved, 'Ticket moved');
  }
}

// NOTE: callers lock and check the gate first; a gate decided anyway is a conflict
export async function closeGate(
  model: TicketsModel,
  gateId: string,
  input: DecideGateInput,
  decidedBy: string,
): Promise<Gate> {
  const gate: Gate | undefined = await model.decideGate(gateId, input, decidedBy);

  if (!gate) throw new ConflictError(`Gate '${gateId}' was already decided`);

  return gate;
}

export function isDone(ticket: PipelineTicket): boolean {
  const done: boolean = ticket.status === 'done';

  return done;
}

// NOTE: the fields every log line about a ticket carries
export function logFields(context: RequestContext, ticket: LoggedTicket): LogFields {
  const fields: LogFields = { context, ticket_id: ticket.id, ticket_key: ticket.key };

  return fields;
}
