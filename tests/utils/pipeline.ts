import {
  AgentType,
  CreateTicketInput,
  StationRecord,
} from '../../src/servers/tickets/tickets.types';
import { GateKind, OpenGate, RiskLevel, Ticket } from '../../src/servers/tickets/tickets.types';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID } from 'crypto';
import API from './api';

// NOTE: moves tickets through the pipeline over the API, reporting their runs as agent pods would

const ticketInput: CreateTicketInput = {
  title: 'Remove the legacy checkout flag',
  description: 'The flag has been fully rolled out since March.',
  origin: 'api',
  repositories: ['Grey-Mother/forge'],
  dod: ['The flag is removed from the code and the config'],
};

const results: Record<AgentType, Record<string, unknown>> = {
  plan: { title: 'Remove the flag', repos: [], plan_md: '## Goal' },
  code: {
    branch: 'agent/code-1',
    pull_requests: [
      {
        repo: 'Grey-Mother/forge',
        number: 87,
        url: 'https://github.com/Grey-Mother/forge/pull/87',
      },
    ],
    unpublished: [],
  },
  review: { reviews: [{ repo: 'Grey-Mother/forge', number: 87, verdict: 'approve' }] },
};

function isCreated(status: number): boolean {
  return status === HttpStatusCodes.CREATED;
}

function headers(): Record<string, string> {
  return { [Headers.X_REQUEST_ID]: randomUUID(), [Headers.X_USER_ID]: randomUUID() };
}

export async function createTicket(level: RiskLevel): Promise<Ticket> {
  const { status, data: ticket } = await API.createTicket(
    { ...ticketInput, risk: { level } },
    headers(),
  );

  if (!isCreated(status)) throw new Error(`Ticket not created: ${status}`);

  return ticket;
}

export async function getTicket(id: string): Promise<Ticket> {
  const { data: ticket } = await API.getTicketById(id, headers());

  return ticket;
}

// NOTE: ends the ticket's open run as succeeded, with the output its agent type sends; answers the ticket
export async function succeed(ticket: Ticket, agentType: AgentType): Promise<Ticket> {
  const run: StationRecord = ticket.stations[ticket.stations.length - 1];
  const output: Record<string, unknown> = {
    version: 1,
    run_id: run.id,
    ticket_id: ticket.id,
    agent_type: agentType,
    status: 'succeeded',
    error: null,
    result: results[agentType],
  };

  await API.reportRun(ticket.id, run.id, output);

  const next: Ticket = await getTicket(ticket.id);

  return next;
}

// NOTE: an R2 ticket whose plan succeeded, waiting at its plan_approval gate
export async function atPlanApproval(): Promise<Ticket> {
  const created: Ticket = await createTicket('R2');
  const waiting: Ticket = await succeed(created, 'plan');

  return waiting;
}

// NOTE: an R1 ticket whose review approved every pull request, waiting at its code_review gate
export async function atCodeReview(): Promise<Ticket> {
  const created: Ticket = await createTicket('R1');
  const planned: Ticket = await succeed(created, 'plan');
  const built: Ticket = await succeed(planned, 'code');
  const waiting: Ticket = await succeed(built, 'review');

  return waiting;
}

const gateTickets: Record<GateKind, () => Promise<Ticket>> = {
  plan_approval: atPlanApproval,
  code_review: atCodeReview,
};

// NOTE: a ticket waiting at an open gate of this kind
export async function atGate(kind: GateKind): Promise<Ticket> {
  const waiting: Ticket = await gateTickets[kind]();

  return waiting;
}

export function openGateOf(ticket: Ticket): OpenGate {
  if (!ticket.gate) throw new Error(`Ticket '${ticket.id}' waits at no gate`);

  return ticket.gate;
}
