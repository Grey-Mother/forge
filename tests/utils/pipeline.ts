import { PipelineStation, PipelineBriefs } from '../../src/servers/pipeline/pipeline.types';
import { PipelineAgent, PipelineCheck } from '../../src/servers/pipeline/pipeline.types';
import { StationKey, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import * as Types from '../../src/servers/tickets/tickets.types';
import { Headers, Pipelines } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomInt, randomUUID } from 'crypto';
import { AxiosResponse } from 'axios';
import githubFake from './github';
import API from './api';

type EndedStatus = 'succeeded' | 'failed';

// NOTE: moves tickets through the pipeline over the API, reporting their runs as agent pods would

export const ticketInput: Types.CreateTicketInput = {
  title: 'Remove the legacy checkout flag',
  description: 'The flag has been fully rolled out since March.',
  origin: 'api',
  repositories: ['Grey-Mother/forge', 'Grey-Mother/agent'],
  dod: ['The flag is removed from the code and the config'],
};

// NOTE: the task every reported run copies into its output, as the agent does with its prompt's
export const runTask: string = '# Remove the legacy checkout flag';

const results: Record<Types.AgentType, Record<string, unknown>> = {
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

// NOTE: an agent as a run gets it: its system prompt, then its role's brief with the run's values in it
function runAgentOf(agent: PipelineAgent, brief: string, values: Types.BriefValues): PipelineAgent {
  const { name, title, description, model, skills, system_prompt }: PipelineAgent = agent;
  const filled: string = Object.entries(values).reduce(
    (text, [key, value]) => text.replaceAll(`{${key}}`, value),
    brief,
  );

  const runAgent: PipelineAgent = {
    name,
    title,
    description,
    ...(model && { model }),
    skills,
    system_prompt: `${system_prompt}${Pipelines.BRIEF_SEPARATOR}${filled}`,
  };

  return runAgent;
}

// NOTE: mirrors the service's rework rule on purpose, as the integration tests' oracle
function hasChecks(checksOn: PipelineCheck[]): boolean {
  const has: boolean = checksOn.length > 0;

  return has;
}

function hasRework(rounds: number): boolean {
  const rework: boolean = rounds > Pipelines.SINGLE_ROUND;

  return rework;
}

function workBriefOf(
  { work, rework }: PipelineBriefs,
  checksOn: PipelineCheck[],
  rounds: number,
): string {
  const reworks: boolean = hasChecks(checksOn) && hasRework(rounds);
  const brief: string = reworks ? `${work}${Pipelines.BRIEF_SEPARATOR}${rework}` : work;

  return brief;
}

// NOTE: a station of the loaded pipeline as a run's prompt carries it in `instructions`: without the agents that are off
export async function getRunInstructions(key: StationKey): Promise<Types.RunInstructions> {
  const pipeline: Pipeline = await getPipeline();
  const instructions: Types.RunInstructions = instructionsOf(pipeline, key);

  return instructions;
}

// NOTE: a station of this pipeline as a run's prompt carries it in `instructions`
export function instructionsOf(pipeline: Pipeline, key: StationKey): Types.RunInstructions {
  const { stations, briefs }: Pipeline = pipeline;
  const [station]: PipelineStation[] = stations.filter((item) => item.key === key);
  const { max_rounds, work, checks = [], advisors = [] }: PipelineStation = station;
  const checksOn: PipelineCheck[] = checks.filter(({ enabled }) => enabled);
  const advisorsOn: PipelineCheck[] = advisors.filter(({ enabled }) => enabled);
  const workBrief: string = workBriefOf(briefs, checksOn, max_rounds);
  const values: Types.BriefValues = {
    station: key,
    max_rounds: String(max_rounds),
    check_count: String(checksOn.length),
  };

  const instructions: Types.RunInstructions = {
    station: key,
    max_rounds,
    work: runAgentOf(work, workBrief, values),
    ...(checksOn.length && { checks: checksOn.map((c) => runAgentOf(c, briefs.check, values)) }),
    ...(advisorsOn.length && {
      advisors: advisorsOn.map((a) => runAgentOf(a, briefs.advise, values)),
    }),
  };

  return instructions;
}

// NOTE: status ready saves it to the backlog instead of starting it
export async function createTicket(
  level: Types.RiskLevel,
  tags: string[] = [],
  status: Types.CreateTicketInput['status'] = 'in_progress',
): Promise<Types.Ticket> {
  const input: Types.CreateTicketInput = { ...ticketInput, risk: { level }, tags, status };
  const sent: Record<string, string> = headers();
  const { status: answered, data: ticket }: AxiosResponse<Types.Ticket> = await API.createTicket(
    input,
    sent,
  );

  if (!isCreated(answered)) throw new Error(`Ticket not created: ${answered}`);

  return ticket;
}

// NOTE: a ticket saved to the backlog: ready at intake, with no run
export async function createBacklogTicket(
  level: Types.RiskLevel,
  tags: string[] = [],
): Promise<Types.Ticket> {
  const ticket: Types.Ticket = await createTicket(level, tags, 'ready');

  return ticket;
}

export async function getTicket(id: string): Promise<Types.Ticket> {
  const { data: ticket }: AxiosResponse<Types.Ticket> = await API.getTicketById(id, headers());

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
  merge: Pick<Types.TicketPullRequest, 'merged' | 'merge_error'> = {},
): Types.TicketPullRequest {
  const shown: Types.TicketPullRequest = {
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
  ticket: Types.Ticket,
  agentType: Types.AgentType,
  result: Record<string, unknown> = results[agentType],
): Promise<Types.Ticket> {
  const next: Types.Ticket = await end(ticket, agentType, 'succeeded', result);

  return next;
}

// NOTE: ends the ticket's open run as failed; answers the ticket
export async function fail(
  ticket: Types.Ticket,
  agentType: Types.AgentType,
): Promise<Types.Ticket> {
  const next: Types.Ticket = await end(ticket, agentType, 'failed', {});

  return next;
}

const errors: Record<EndedStatus, string | undefined> = {
  succeeded: undefined,
  failed: 'The agent stopped',
};

async function end(
  ticket: Types.Ticket,
  agentType: Types.AgentType,
  status: EndedStatus,
  result: Record<string, unknown>,
): Promise<Types.Ticket> {
  const run: Types.StationRecord = ticket.stations[ticket.stations.length - 1];
  const error: string | undefined = errors[status];
  const output: Record<string, unknown> = {
    version: 1,
    run_id: run.id,
    ticket_id: ticket.id,
    agent_type: agentType,
    status,
    ...(error && { error }),
    task: runTask,
    result,
  };

  await API.reportRun(ticket.id, run.id, output);

  const next: Types.Ticket = await getTicket(ticket.id);

  return next;
}

// NOTE: an R2 ticket whose plan succeeded, waiting at its plan_approval gate
export async function atPlanApproval(): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R2');
  const waiting: Types.Ticket = await succeed(created, 'plan');

  return waiting;
}

// NOTE: an R1 ticket whose review approved every pull request, waiting at its code_review gate
export async function atCodeReview(
  pulls: PullRequestRef[] = [newPullRequest()],
  tags: string[] = [],
): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R1', tags);
  const planned: Types.Ticket = await succeed(created, 'plan');
  const built: Types.Ticket = await succeed(planned, 'code', codeResultOf(pulls));
  const waiting: Types.Ticket = await succeed(built, 'review', reviewResultOf(pulls));

  return waiting;
}

// NOTE: an R0 ticket whose build opened these pull requests, with its review run still open
export async function inReview(pulls: PullRequestRef[]): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R0');
  const reviewing: Types.Ticket = await succeed(created, 'code', codeResultOf(pulls));

  return reviewing;
}

// NOTE: an R0 ticket whose merge failed on `failing` after it merged `merged`, waiting at code_review
export async function mergeFailed(
  merged: PullRequestRef,
  failing: PullRequestRef,
): Promise<Types.Ticket> {
  const pulls: PullRequestRef[] = [merged, failing];
  const created: Types.Ticket = await createTicket('R0');
  const built: Types.Ticket = await succeed(created, 'code', codeResultOf(pulls));

  githubFake.setPull(failing.repo, failing.number, {
    failMerge: { status: HttpStatusCodes.METHOD_NOT_ALLOWED, message: 'Required status check' },
  });

  const waiting: Types.Ticket = await succeed(built, 'review', reviewResultOf(pulls));

  return waiting;
}

// NOTE: an R1 ticket whose code_review was approved, so forge merged it: done at deploy
export async function doneTicket(tags: string[] = []): Promise<Types.Ticket> {
  const waiting: Types.Ticket = await atCodeReview([newPullRequest()], tags);
  const gate: Types.OpenGate = openGateOf(waiting);
  const sent: Record<string, string> = headers();

  await API.decideGate(gate.id, { status: 'approved' }, sent);

  const done: Types.Ticket = await getTicket(waiting.id);

  return done;
}

const gateTickets: Record<Types.GateKind, () => Promise<Types.Ticket>> = {
  plan_approval: atPlanApproval,
  code_review: () => atCodeReview(),
};

// NOTE: a ticket waiting at an open gate of this kind
export async function atGate(kind: Types.GateKind): Promise<Types.Ticket> {
  const waiting: Types.Ticket = await gateTickets[kind]();

  return waiting;
}

// NOTE: where a ticket is and the gate it waits at, for one assertion
export function stateOf({
  status,
  station,
  gate,
}: Types.Ticket): Pick<Types.Ticket, 'status' | 'station' | 'gate'> {
  const state: Pick<Types.Ticket, 'status' | 'station' | 'gate'> = {
    status,
    station,
    ...(gate && { gate }),
  };

  return state;
}

// NOTE: a gate as the API answers it once decided; when it was decided may be any time
export function decidedGateOf(
  ticket: Types.Ticket,
  gate: Types.OpenGate,
  status: Types.GateDecision,
  decided_by: string,
): Types.Gate {
  const decided: Types.Gate = {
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

// NOTE: a backlog ticket as a start answers it: in progress with one requested run, at the top
export function startedOf(ticket: Types.Ticket, station: Types.AgentStation): Types.Ticket {
  const started: Types.Ticket = {
    ...ticket,
    status: 'in_progress',
    station,
    stations: [{ id: expect.any(String), name: station, status: 'requested', attempt: 1 }],
    rank: expect.any(Number),
    modified: expect.any(String),
  };

  return started;
}

function isOpenRun({ status }: Types.StationRecord): boolean {
  const open: boolean = status === 'requested' || status === 'running';

  return open;
}

// NOTE: a ticket as a cancel answers it: its open run failed and its gate gone, at the same station and rank
export function cancelledOf(before: Types.Ticket): Types.Ticket {
  const { gate: _gate, ...rest }: Types.Ticket = before;
  const stations: Types.StationRecord[] = before.stations.map((run): Types.StationRecord =>
    isOpenRun(run) ? { ...run, status: 'failed' } : run,
  );

  const cancelled: Types.Ticket = {
    ...rest,
    status: 'cancelled',
    stations,
    modified: expect.any(String),
  };

  return cancelled;
}

// NOTE: an R0 ticket a person cancelled while its build was running; its build run ended cancelled
export async function cancelledWhileBuilding(): Promise<Types.Ticket> {
  const ticket: Types.Ticket = await createTicket('R0');
  const [run]: Types.StationRecord[] = ticket.stations;
  const sent: Record<string, string> = headers();

  await API.reportRun(ticket.id, run.id, { status: 'running' });
  await API.updateTicket(ticket.id, { status: 'cancelled' }, sent);

  const cancelled: Types.Ticket = await getTicket(ticket.id);

  return cancelled;
}

// NOTE: a cancelled build run as a late succeeded report is answered: still failed, with the late result
export function lateBuildOf(
  ticket: Types.Ticket,
  run: Types.StationRecord,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const late: Record<string, unknown> = {
    id: run.id,
    ticket_id: ticket.id,
    name: 'build',
    attempt: 1,
    status: 'failed',
    error: 'cancelled',
    result,
    started: expect.any(String),
    finished: expect.any(String),
    created: expect.any(String),
    modified: expect.any(String),
  };

  return late;
}

export function openGateOf(ticket: Types.Ticket): Types.OpenGate {
  if (!ticket.gate) throw new Error(`Ticket '${ticket.id}' waits at no gate`);

  return ticket.gate;
}
