import { ArtifactSummary, Artifact } from '../../src/servers/artifacts/artifacts.types';
import { CreateArtifactInput } from '../../src/servers/artifacts/artifacts.types';
import { StationKey, Pipeline } from '../../src/servers/pipeline/pipeline.types';
import { buildInstructions, buildReportedParts } from './builders';
import * as Types from '../../src/servers/tickets/tickets.types';
import { Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { randomInt, randomUUID } from 'crypto';
import { buildImageInput } from './builders';
import { AxiosResponse } from 'axios';
import { vi } from 'vitest';
import githubFake from './github';
import API from './api';
import DB from './db';

type EndedStatus = 'succeeded' | 'failed';

// NOTE: moves tickets through the pipeline over the API, reporting their runs as agent pods would

export const ticketInput: Types.CreateTicketInput = {
  title: 'Remove the legacy checkout flag',
  description: 'The flag has been fully rolled out since March.',
  origin: 'api',
  repositories: ['Grey-Mother/forge', 'Grey-Mother/agent'],
  dod: ['The flag is removed from the code and the config'],
};

// NOTE: the task every reported run copies into its output, as the agent does with its instructions'
export const runTask: string = '# Remove the legacy checkout flag';

// NOTE: the running forge's BUDGET_TICKET_CAP_USD (loadEnv.sh local), read from the same .env
export const ticketCap: number = readTicketCap();
// NOTE: what a run past the cap costs; the cap is checked after the fact, so one run goes over
const overCapCost: number = ticketCap + 0.5;

const results: Record<Types.AgentType, Record<string, unknown>> = {
  plan: { title: 'Remove the flag', repos: [], plan_md: '## Goal' },
  code: {
    branch: 'agent/code-1',
    unpublished: [],
    pull_requests: [
      {
        repository: 'Grey-Mother/forge',
        number: 87,
        url: 'https://github.com/Grey-Mother/forge/pull/87',
      },
    ],
  },
  review: { reviews: [{ repository: 'Grey-Mother/forge', number: 87, verdict: 'approve' }] },
};

// NOTE: fails at load, so a stale .env is named instead of every budget test failing on NaN
function readTicketCap(): number {
  const cap: number = Number(process.env.BUDGET_TICKET_CAP_USD);

  if (!Number.isFinite(cap)) {
    throw new Error('BUDGET_TICKET_CAP_USD is not a number in .env; rerun ./loadEnv.sh local');
  }

  return cap;
}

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

function isPlan({ type }: ArtifactSummary): boolean {
  const plan: boolean = type === 'plan';

  return plan;
}

// NOTE: the content of the ticket's latest plan, the last one attached; empty without one
export async function getPlanContent(ticket: Types.Ticket): Promise<string> {
  const latest: ArtifactSummary | undefined = ticket.artifacts.findLast(isPlan);

  if (!latest) return '';

  const { data: plan }: AxiosResponse<Artifact> = await API.getArtifactById(latest.id, headers());
  const content: string = plan.content;

  return content;
}

// NOTE: what a run of this station gets for this ticket from the loaded pipeline, after these decisions asked for changes
export async function getInstructions(
  key: StationKey,
  ticket: Types.Ticket,
  decisions: Types.Gate[] = [],
): Promise<Types.RunInstructions> {
  const pipeline: Pipeline = await getPipeline();
  const plan: string = await getPlanContent(ticket);
  const instructions: Types.RunInstructions = buildInstructions(
    pipeline,
    key,
    ticket,
    decisions,
    plan,
  );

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

// NOTE: an R0 ticket whose plan succeeded, with its build run requested: its stations are [plan, build]
export async function atBuild(): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R0');
  const planned: Types.Ticket = await succeed(created, 'plan');

  return planned;
}

// NOTE: a ticket saved to the backlog: ready at intake, with no run
export async function createBacklogTicket(
  level: Types.RiskLevel,
  tags: string[] = [],
): Promise<Types.Ticket> {
  const ticket: Types.Ticket = await createTicket(level, tags, 'ready');

  return ticket;
}

// NOTE: a backlog ticket that waits for these, by key or id
export async function createWaiting(waits_for: string[]): Promise<Types.Ticket> {
  const input: Types.CreateTicketInput = { ...ticketInput, status: 'ready', waits_for };
  const sent: Record<string, string> = headers();
  const { status, data: ticket }: AxiosResponse<Types.Ticket> = await API.createTicket(input, sent);

  if (!isCreated(status)) throw new Error(`Ticket not created: ${status}`);

  return ticket;
}

// NOTE: a task of the epic, straight to Postgres, as no API makes a ticket a task yet
export async function addTask(
  { id: parent_id }: Types.Ticket,
  part_number: number,
  { waits_for = [], start_by_hand = false }: { waits_for?: string[]; start_by_hand?: boolean } = {},
): Promise<Types.Ticket> {
  const { id }: Types.Ticket = await createWaiting(waits_for);

  await DB.setPart(id, { parent_id, part_number, start_by_hand });

  const task: Types.Ticket = await getTicket(id);

  return task;
}

export async function deleteTicket({ id }: Types.Ticket): Promise<AxiosResponse<unknown>> {
  const response: AxiosResponse<unknown> = await API.deleteTicketById(id, headers());

  return response;
}

export async function getTicket(id: string): Promise<Types.Ticket> {
  const { data: ticket }: AxiosResponse<Types.Ticket> = await API.getTicketById(id, headers());

  return ticket;
}

// NOTE: a pull request a build run opened, as the hook and GitHub name it
export interface PullRequestRef {
  repository: string;
  number: number;
}

// NOTE: a pull request no other test reports, so its row and GitHub calls are the test's own
export function newPullRequest(repository: string = 'Grey-Mother/forge'): PullRequestRef {
  const pull: PullRequestRef = { repository, number: randomInt(1, 2_000_000_000) };

  return pull;
}

// NOTE: a build run's result that opened these pull requests
export function codeResultOf(pulls: PullRequestRef[]): Record<string, unknown> {
  const pullRequests: Record<string, unknown>[] = pulls.map(({ repository, number }) => ({
    repository,
    number,
    url: `https://github.com/${repository}/pull/${number}`,
  }));

  const result: Record<string, unknown> = { ...results.code, pull_requests: pullRequests };

  return result;
}

// NOTE: a pull request as the ticket shows it, by its repository lower-cased
export function shownPullRequestOf(
  { repository, number }: PullRequestRef,
  merge: Pick<Types.TicketPullRequest, 'merged' | 'merge_error' | 'checks'> = {},
): Types.TicketPullRequest {
  const shown: Types.TicketPullRequest = {
    repository: repository.toLowerCase(),
    number,
    url: `https://github.com/${repository}/pull/${number}`,
    checks: { status: 'passed', failed: [] },
    ...merge,
  };

  return shown;
}

// NOTE: a review run's result that gives each of these pull requests this verdict
export function reviewResultOf(
  pulls: PullRequestRef[],
  verdict: Types.ReviewVerdict = 'approve',
): Record<string, unknown> {
  const reviews: Record<string, unknown>[] = pulls.map(({ repository, number }) => ({
    repository,
    number,
    verdict,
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
  usage?: Record<string, unknown>,
): Promise<Types.Ticket> {
  const run: Types.RunSummary = ticket.runs[ticket.runs.length - 1];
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
    ...(usage && { usage }),
  };

  await API.reportRun(ticket.id, run.id, output);

  const next: Types.Ticket = await checked(ticket.id);

  return next;
}

// NOTE: in progress at build with no open build run: forge's next sweep reads the checks from the fake GitHub. An open
// run of another station counts as waiting: forge reads a ticket and its runs apart, so a read while it moves on can
// still say build next to the new review run
export function waitsForChecks({ status, station, runs }: Types.Ticket): boolean {
  const isBuilding: boolean = runs.some((run) => run.station === 'build' && isOpenRun(run));
  const waits: boolean = status === 'in_progress' && station === 'build' && !isBuilding;

  return waits;
}

// NOTE: the ticket once its checks ended, or at once when it waits for none
export async function checked(id: string): Promise<Types.Ticket> {
  const ticket: Types.Ticket = await vi.waitFor(
    async () => {
      const read: Types.Ticket = await getTicket(id);

      if (waitsForChecks(read)) throw new Error(`Ticket '${id}' still waits for its checks`);

      return read;
    },
    { timeout: 10_000, interval: 200 },
  );

  return ticket;
}

// NOTE: an R2 ticket whose plan run succeeded with this cost, waiting at its plan_approval gate
export async function succeedWithCost(cost: number): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R2');
  const waiting: Types.Ticket = await end(created, 'plan', 'succeeded', results.plan, { cost });

  return waiting;
}

// NOTE: ends the ticket's open run as succeeded with a cost that takes the ticket past its cap
export async function succeedOverCap(
  ticket: Types.Ticket,
  agentType: Types.AgentType,
  result: Record<string, unknown> = results[agentType],
): Promise<Types.Ticket> {
  const next: Types.Ticket = await end(ticket, agentType, 'succeeded', result, {
    cost: overCapCost,
  });

  return next;
}

// NOTE: an R1 ticket whose plan cost past its cap, waiting at a budget gate at build
export async function atBudgetGate(): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R1');
  const waiting: Types.Ticket = await succeedOverCap(created, 'plan');

  return waiting;
}

// NOTE: an R1 ticket whose build opened these pull requests and cost past its cap, waiting at a budget gate at review
export async function builtOverCap(pulls: PullRequestRef[]): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R1');
  const planned: Types.Ticket = await succeed(created, 'plan');
  const waiting: Types.Ticket = await succeedOverCap(planned, 'code', codeResultOf(pulls));

  return waiting;
}

// NOTE: an R2 ticket whose plan succeeded, waiting at its plan_approval gate
export async function atPlanApproval(): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R2');
  const waiting: Types.Ticket = await succeed(created, 'plan');

  return waiting;
}

// NOTE: a ticket whose plan proposed these parts, waiting at its plan_approval gate
export async function atEpicApproval(
  parts: Record<string, unknown>[] = buildReportedParts(2),
  level: Types.RiskLevel = 'R2',
): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket(level);
  const repositories: unknown[] = [...new Set(parts.flatMap((part) => part.repositories))];
  const waiting: Types.Ticket = await succeed(created, 'plan', { repositories, parts });

  return waiting;
}

// NOTE: approves the plan and makes its parts tasks; answers the epic with those that could start started
export async function split(waiting: Types.Ticket): Promise<Types.Ticket> {
  const { id }: Types.OpenGate = openGateOf(waiting);
  const input: Types.DecideGateInput = { status: 'approved', split: true };
  const { status }: AxiosResponse<unknown> = await API.decideGate(id, input, headers());

  if (!isOk(status)) throw new Error(`Plan not split: ${status}`);

  const epic: Types.Ticket = await getTicket(waiting.id);

  return epic;
}

// NOTE: attaches a plan with this content to a ticket, as its latest one
export async function attachPlan(ticketId: string, content: string): Promise<Artifact> {
  const sent: Record<string, string> = headers();
  const input: CreateArtifactInput = { type: 'plan', name: 'Plan', content };
  const { data: plan }: AxiosResponse<Artifact> = await API.createArtifact(input, sent);

  await API.attachArtifacts(ticketId, [plan], sent);

  return plan;
}

// NOTE: comments on lines of this plan, as this person
export async function commentOn(
  ticketId: string,
  { id, modified }: Artifact,
  comment: Pick<Types.CreatePlanCommentInput, 'start_line' | 'end_line' | 'quote' | 'body'>,
  sent: Record<string, string> = headers(),
): Promise<Types.PlanComment> {
  const input: Types.CreatePlanCommentInput = { artifact_id: id, version: modified, ...comment };
  const { status, data }: AxiosResponse<Types.PlanComment> = await API.createPlanComment(
    ticketId,
    input,
    sent,
  );

  if (!isCreated(status)) throw new Error(`Comment not created: ${status}`);

  return data;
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

// NOTE: a ticket whose build opened these pull requests, with its review run still open
export async function inReview(
  pulls: PullRequestRef[],
  level: Types.RiskLevel = 'R0',
): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket(level);
  const planned: Types.Ticket = await succeed(created, 'plan');
  const reviewing: Types.Ticket = await build(planned, pulls);

  return reviewing;
}

// NOTE: ends the open build run with these pull requests
export async function build(
  building: Types.Ticket,
  pulls: PullRequestRef[],
): Promise<Types.Ticket> {
  const result: Record<string, unknown> = codeResultOf(pulls);
  const reviewing: Types.Ticket = await succeed(building, 'code', result);

  return reviewing;
}

// NOTE: ends the open review run asking for changes on each of these pull requests
async function refuse(reviewing: Types.Ticket, pulls: PullRequestRef[]): Promise<Types.Ticket> {
  const result: Record<string, unknown> = reviewResultOf(pulls, 'request_changes');
  const next: Types.Ticket = await succeed(reviewing, 'review', result);

  return next;
}

// NOTE: a ticket whose first review asked for changes, with its fix build requested
export async function refusedOnce(
  pulls: PullRequestRef[],
  level: Types.RiskLevel = 'R0',
): Promise<Types.Ticket> {
  const reviewing: Types.Ticket = await inReview(pulls, level);
  const fixing: Types.Ticket = await refuse(reviewing, pulls);

  return fixing;
}

// NOTE: a fix build and the review that refuses it again
export async function refuseAgain(
  fixing: Types.Ticket,
  pulls: PullRequestRef[],
): Promise<Types.Ticket> {
  const reviewing: Types.Ticket = await build(fixing, pulls);
  const next: Types.Ticket = await refuse(reviewing, pulls);

  return next;
}

// NOTE: an R0 ticket whose two rounds (REVIEW_MAX_ROUNDS) are used up, waiting at its code_review gate
export async function refusedThrice(pulls: PullRequestRef[]): Promise<Types.Ticket> {
  const first: Types.Ticket = await refusedOnce(pulls);
  const second: Types.Ticket = await refuseAgain(first, pulls);
  const waiting: Types.Ticket = await refuseAgain(second, pulls);

  return waiting;
}

// NOTE: approves the gate the ticket waits at
export async function approveGate(ticket: Types.Ticket): Promise<Types.Ticket> {
  const { id }: Types.OpenGate = openGateOf(ticket);
  const sent: Record<string, string> = headers();

  await API.decideGate(id, { status: 'approved' }, sent);

  const next: Types.Ticket = await getTicket(ticket.id);

  return next;
}

// NOTE: an R0 ticket whose merge failed on `failing` after it merged `merged`, waiting at code_review
export async function mergeFailed(
  merged: PullRequestRef,
  failing: PullRequestRef,
): Promise<Types.Ticket> {
  const pulls: PullRequestRef[] = [merged, failing];
  const created: Types.Ticket = await atBuild();
  const built: Types.Ticket = await succeed(created, 'code', codeResultOf(pulls));

  githubFake.setPull(failing.repository, failing.number, {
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

// NOTE: a build run's result that opened these pull requests and saved a screenshot; a report only names an artifact by id
export async function shownCodeResultOf(pulls: PullRequestRef[]): Promise<Record<string, unknown>> {
  const input: CreateArtifactInput = buildImageInput();
  const sent: Record<string, string> = headers();
  const { status, data }: AxiosResponse<Artifact> = await API.createArtifact(input, sent);

  if (!isCreated(status)) throw new Error(`Screenshot not created: ${status}`);

  const result: Record<string, unknown> = { ...codeResultOf(pulls), artifacts: [{ id: data.id }] };

  return result;
}

// NOTE: an R1 ticket whose build opened these pull requests and saved a screenshot, waiting at its ui_check gate
export async function atUiCheck(
  pulls: PullRequestRef[] = [newPullRequest()],
): Promise<Types.Ticket> {
  const created: Types.Ticket = await createTicket('R1');
  const planned: Types.Ticket = await succeed(created, 'plan');
  const result: Record<string, unknown> = await shownCodeResultOf(pulls);
  const waiting: Types.Ticket = await succeed(planned, 'code', result);

  return waiting;
}

const gateTickets: Record<Types.GateKind, () => Promise<Types.Ticket>> = {
  plan_approval: atPlanApproval,
  ui_check: () => atUiCheck(),
  code_review: () => atCodeReview(),
  budget: atBudgetGate,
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

// NOTE: what names a pull request on a gate, by its repository lower-cased
export function keyOf({ repository, number }: PullRequestRef): Types.PullRequestKey {
  const key: Types.PullRequestKey = { repository: repository.toLowerCase(), number };

  return key;
}

// NOTE: a gate as the API answers it once decided; when it was decided may be any time
export function decidedGateOf(
  ticket: Types.Ticket,
  gate: Types.OpenGate,
  status: Types.GateDecision,
  decided_by: string,
  pull_requests?: Types.PullRequestKey[],
): Types.Gate {
  const decided: Types.Gate = {
    id: gate.id,
    ticket_id: ticket.id,
    kind: gate.kind,
    status,
    decided_by,
    decided: expect.any(String),
    ...(pull_requests && { pull_requests }),
    created: gate.created,
    modified: expect.any(String),
  };

  return decided;
}

function isOpenGate({ status }: Types.Gate): boolean {
  const open: boolean = status === 'open';

  return open;
}

// NOTE: the ticket's whole list of gates once a person decided its open one
export function gatesAfter(
  { gates }: Types.Ticket,
  status: Types.GateDecision,
  pull_requests?: Types.PullRequestKey[],
): Types.Gate[] {
  const decision: Omit<Types.Gate, 'id' | 'ticket_id' | 'kind' | 'created'> = {
    status,
    ...(pull_requests && { pull_requests }),
    decided_by: expect.any(String),
    decided: expect.any(String),
    modified: expect.any(String),
  };

  const decided: Types.Gate[] = gates.map((gate): Types.Gate =>
    isOpenGate(gate) ? { ...gate, ...decision } : gate,
  );

  return decided;
}

// NOTE: a ticket as the list answers it
export function summaryOf(ticket: Types.Ticket): Types.TicketSummary {
  const {
    runs: _runs,
    gates: _gates,
    artifacts: _artifacts,
    parts: _parts,
    ...summary
  }: Types.Ticket = ticket;

  return summary;
}

// NOTE: a backlog ticket as a start answers it: in progress with one requested run, at the top
export function startedOf(ticket: Types.Ticket, station: Types.AgentStation): Types.Ticket {
  const started: Types.Ticket = {
    ...ticket,
    status: 'in_progress',
    station,
    runs: [
      {
        id: expect.any(String),
        station,
        status: 'requested',
        attempt: 1,
        created: expect.any(String),
      },
    ],
    rank: expect.any(Number),
    modified: expect.any(String),
  };

  return started;
}

function isOpenRun({ status }: Types.RunSummary): boolean {
  const open: boolean = status === 'requested' || status === 'running';

  return open;
}

function endedRunsOf({ runs }: Types.Ticket, reason: string): Types.RunSummary[] {
  const ended: Types.RunSummary[] = runs.map((run): Types.RunSummary =>
    isOpenRun(run) ? { ...run, status: 'failed', reason, finished: expect.any(String) } : run,
  );

  return ended;
}

// NOTE: a ticket as a stop answers it: its open run failed, at the same station and rank, with no new gate
export function stoppedOf(before: Types.Ticket): Types.Ticket {
  const stopped: Types.Ticket = {
    ...before,
    status: 'waiting',
    runs: endedRunsOf(before, 'stopped'),
    modified: expect.any(String),
  };

  return stopped;
}

// NOTE: a ticket as a cancel answers it: its open run failed and its gate gone, at the same station and rank
export function cancelledOf(before: Types.Ticket): Types.Ticket {
  const { gate: _gate, ...rest }: Types.Ticket = before;
  const cancelled: Types.Ticket = {
    ...rest,
    status: 'cancelled',
    runs: endedRunsOf(before, 'cancelled'),
    gates: gatesAfter(before, 'rejected'),
    modified: expect.any(String),
  };

  return cancelled;
}

// NOTE: an R0 ticket whose build run is running
export async function whileBuilding(): Promise<Types.Ticket> {
  const ticket: Types.Ticket = await atBuild();
  const [, run]: Types.RunSummary[] = ticket.runs;

  await API.reportRun(ticket.id, run.id, { status: 'running' });

  const building: Types.Ticket = await getTicket(ticket.id);

  return building;
}

// NOTE: an R0 ticket a person cancelled while its build was running; its build run ended cancelled
export async function cancelledWhileBuilding(): Promise<Types.Ticket> {
  const ticket: Types.Ticket = await whileBuilding();
  const sent: Record<string, string> = headers();

  await API.updateTicket(ticket.id, { status: 'cancelled' }, sent);

  const cancelled: Types.Ticket = await getTicket(ticket.id);

  return cancelled;
}

// NOTE: a cancelled build run as a late succeeded report is answered: still failed, with the late result
export function lateBuildOf(
  ticket: Types.Ticket,
  run: Types.RunSummary,
  result: Record<string, unknown>,
): Record<string, unknown> {
  const late: Record<string, unknown> = {
    id: run.id,
    ticket_id: ticket.id,
    station: 'build',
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
