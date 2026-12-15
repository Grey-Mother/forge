import { GateKind, OpenGate, RiskLevel, Ticket } from '../../src/servers/tickets/tickets.types';
import { Gate, GateDecision, TicketPullRequest } from '../../src/servers/tickets/tickets.types';
import { AgentType, CreateTicketInput } from '../../src/servers/tickets/tickets.types';
import { PipelineStation, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { StationRecord } from '../../src/servers/tickets/tickets.types';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomInt, randomUUID } from 'crypto';
import { AxiosResponse } from 'axios';
import API from './api';

type EndedStatus = 'succeeded' | 'failed';

// NOTE: moves tickets through the pipeline over the API, reporting their runs as agent pods would

export const ticketInput: CreateTicketInput = {
  title: 'Remove the legacy checkout flag',
  description: 'The flag has been fully rolled out since March.',
  origin: 'api',
  repositories: ['Grey-Mother/forge', 'Grey-Mother/agent'],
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
  const created: boolean = status === HttpStatusCodes.CREATED;

  return created;
}

function isOk(status: number): boolean {
  const ok: boolean = status === HttpStatusCodes.OK;

  return ok;
}

export function headers(): Record<string, string> {
  const sent: Record<string, string> = {
    [Headers.X_REQUEST_ID]: randomUUID(),
    [Headers.X_USER_ID]: randomUUID(),
  };

  return sent;
}

// NOTE: the pipeline the running app loaded, which every ticket a test creates is stamped with
export async function getPipeline(): Promise<Pipeline> {
  const { status, data: pipeline }: AxiosResponse<Pipeline> = await API.getPipeline(headers());

  if (!isOk(status)) throw new Error(`Pipeline not read: ${status}`);

  return pipeline;
}

// NOTE: a station as a run's prompt carries it in `instructions`: without the checks and advisors that are off
export async function getRunStation(key: PipelineStation['key']): Promise<PipelineStation> {
  const pipeline: Pipeline = await getPipeline();
  const [{ checks = [], advisors = [], ...rest }]: PipelineStation[] = pipeline.stations.filter(
    (station) => station.key === key,
  );

  const checksOn: PipelineStation['checks'] = checks.filter(({ enabled }) => enabled);
  const advisorsOn: PipelineStation['advisors'] = advisors.filter(({ enabled }) => enabled);
  const station: PipelineStation = {
    ...rest,
    ...(checksOn.length && { checks: checksOn }),
    ...(advisorsOn.length && { advisors: advisorsOn }),
  };

  return station;
}

export async function createTicket(level: RiskLevel): Promise<Ticket> {
  const input: CreateTicketInput = { ...ticketInput, risk: { level } };
  const { status, data: ticket }: AxiosResponse<Ticket> = await API.createTicket(input, headers());

  if (!isCreated(status)) throw new Error(`Ticket not created: ${status}`);

  return ticket;
}

export async function getTicket(id: string): Promise<Ticket> {
  const { data: ticket }: AxiosResponse<Ticket> = await API.getTicketById(id, headers());

  return ticket;
}

// NOTE: a pull request a build run opened, as the hook and GitHub name it
export interface PullRequestRef {
  repo: string;
  number: number;
}

// NOTE: a pull request no other test reports, so its row and GitHub calls are the test's own
export function newPullRequest(repo: string = 'Grey-Mother/forge'): PullRequestRef {
  const pull: PullRequestRef = { repo, number: randomInt(1, 2_000_000_000) };

  return pull;
}

// NOTE: a build run's result that opened these pull requests
export function codeResultOf(pulls: PullRequestRef[]): Record<string, unknown> {
  const pullRequests: Record<string, unknown>[] = pulls.map(({ repo, number }) => ({
    repo,
    number,
    url: `https://github.com/${repo}/pull/${number}`,
  }));

  const result: Record<string, unknown> = { ...results.code, pull_requests: pullRequests };

  return result;
}

// NOTE: a pull request as the ticket shows it, by its repo lower-cased
export function shownPullRequestOf(
  { repo, number }: PullRequestRef,
  merge: Pick<TicketPullRequest, 'merged' | 'merge_error'> = {},
): TicketPullRequest {
  const shown: TicketPullRequest = {
    repo: repo.toLowerCase(),
    number,
    url: `https://github.com/${repo}/pull/${number}`,
    ...merge,
  };

  return shown;
}

// NOTE: a review run's result that approves each of these pull requests
export function reviewResultOf(pulls: PullRequestRef[]): Record<string, unknown> {
  const reviews: Record<string, unknown>[] = pulls.map(({ repo, number }) => ({
    repo,
    number,
    verdict: 'approve',
  }));

  const result: Record<string, unknown> = { reviews };

  return result;
}

// NOTE: ends the ticket's open run as succeeded, with its agent type's output or `result` instead
export async function succeed(
  ticket: Ticket,
  agentType: AgentType,
  result: Record<string, unknown> = results[agentType],
): Promise<Ticket> {
  const next: Ticket = await end(ticket, agentType, 'succeeded', result);

  return next;
}

// NOTE: ends the ticket's open run as failed; answers the ticket
export async function fail(ticket: Ticket, agentType: AgentType): Promise<Ticket> {
  const next: Ticket = await end(ticket, agentType, 'failed', {});

  return next;
}

const errors: Record<EndedStatus, string | undefined> = {
  succeeded: undefined,
  failed: 'The agent stopped',
};

async function end(
  ticket: Ticket,
  agentType: AgentType,
  status: EndedStatus,
  result: Record<string, unknown>,
): Promise<Ticket> {
  const run: StationRecord = ticket.stations[ticket.stations.length - 1];
  const error: string | undefined = errors[status];
  const output: Record<string, unknown> = {
    version: 1,
    run_id: run.id,
    ticket_id: ticket.id,
    agent_type: agentType,
    status,
    ...(error && { error }),
    result,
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
export async function atCodeReview(pulls: PullRequestRef[] = [newPullRequest()]): Promise<Ticket> {
  const created: Ticket = await createTicket('R1');
  const planned: Ticket = await succeed(created, 'plan');
  const built: Ticket = await succeed(planned, 'code', codeResultOf(pulls));
  const waiting: Ticket = await succeed(built, 'review', reviewResultOf(pulls));

  return waiting;
}

// NOTE: an R0 ticket whose build opened these pull requests, with its review run still open
export async function inReview(pulls: PullRequestRef[]): Promise<Ticket> {
  const created: Ticket = await createTicket('R0');
  const reviewing: Ticket = await succeed(created, 'code', codeResultOf(pulls));

  return reviewing;
}

const gateTickets: Record<GateKind, () => Promise<Ticket>> = {
  plan_approval: atPlanApproval,
  code_review: () => atCodeReview(),
};

// NOTE: a ticket waiting at an open gate of this kind
export async function atGate(kind: GateKind): Promise<Ticket> {
  const waiting: Ticket = await gateTickets[kind]();

  return waiting;
}

// NOTE: where a ticket is and the gate it waits at, for one assertion
export function stateOf({
  status,
  station,
  gate,
}: Ticket): Pick<Ticket, 'status' | 'station' | 'gate'> {
  const state: Pick<Ticket, 'status' | 'station' | 'gate'> = {
    status,
    station,
    ...(gate && { gate }),
  };

  return state;
}

// NOTE: a gate as the API answers it once decided; when it was decided may be any time
export function decidedGateOf(
  ticket: Ticket,
  gate: OpenGate,
  status: GateDecision,
  decided_by: string,
): Gate {
  const decided: Gate = {
    id: gate.id,
    ticket_id: ticket.id,
    kind: gate.kind,
    status,
    decided_by,
    decided: expect.any(String),
    created: gate.created,
    modified: expect.any(String),
  };

  return decided;
}

export function openGateOf(ticket: Ticket): OpenGate {
  if (!ticket.gate) throw new Error(`Ticket '${ticket.id}' waits at no gate`);

  return ticket.gate;
}
