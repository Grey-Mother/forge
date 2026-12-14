import {
  createArtifactSchema,
  CreateArtifactInput,
  artifactSchema,
  Artifact,
} from '../artifacts/artifacts.types';
import { PullRequestRow } from '../../integrations/postgres/postgres.types';
import { RequestContext } from '../../middlewares/context';
import { z } from 'zod';

export const TICKET_TYPES = ['feature', 'bug', 'chore', 'triage'] as const;
export const TICKET_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export const RISK_LEVELS = ['R0', 'R1', 'R2', 'R3'] as const;
export const TICKET_ORIGINS = ['ui', 'api', 'mcp', 'monitoring', 'import'] as const;
export const STATIONS = ['intake', 'plan', 'build', 'review', 'deploy'] as const;
export const RUN_STATUSES = ['requested', 'running', 'succeeded', 'incomplete', 'failed'] as const;
export const OPEN_RUN_STATUSES = ['requested', 'running'] as const;
export const ENDED_RUN_STATUSES = ['succeeded', 'incomplete', 'failed'] as const;
export const AGENT_TYPES = ['plan', 'code', 'review'] as const;
export const GATE_KINDS = ['plan_approval', 'code_review'] as const;
export const GATE_STATUSES = ['open', 'approved', 'rejected', 'changes_requested'] as const;
export const REVIEW_VERDICTS = ['approve', 'request_changes', 'comment'] as const;
// NOTE: a ticket still moving through the pipeline; its pull requests are not another run's to take
export const LIVE_TICKET_STATUSES = ['ready', 'in_progress', 'waiting'] as const;
export const TICKET_STATUSES = [
  'ready',
  'in_progress',
  'waiting',
  'done',
  'cancelled',
  'failed',
  'rolled_back',
] as const;

export const riskSchema = z
  .object({
    level: z.enum(RISK_LEVELS),
    reason: z.string().optional(),
  })
  .strict();

export type Risk = z.infer<typeof riskSchema>;
export type Station = (typeof STATIONS)[number];
export type RunStatus = (typeof RUN_STATUSES)[number];
export type EndedRunStatus = (typeof ENDED_RUN_STATUSES)[number];
export type AgentType = (typeof AGENT_TYPES)[number];
export type GateKind = (typeof GATE_KINDS)[number];
export type GateStatus = (typeof GATE_STATUSES)[number];
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export type RiskLevel = (typeof RISK_LEVELS)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];

/*
  NOTE: glossary
  - A run is one attempt of a station on a ticket. It is a row of the `stations` table, a
    `StationRecord` on the ticket, and its id is the run_id the agent pod reports on.
  - A station is where a ticket is (`Station`); an agent station is one an agent runs
    (`AgentStation`: plan, build, review). The agent type is the kind of agent the pod deploys for
    it (`AgentType`: plan, code, review), so the build station runs the code agent.
 */

// NOTE: the stations an agent runs, and the agent type that runs each; forge owns this mapping
export const STATION_AGENT_TYPES = {
  plan: 'plan',
  build: 'code',
  review: 'review',
} as const satisfies Partial<Record<Station, AgentType>>;

export type AgentStation = keyof typeof STATION_AGENT_TYPES;

// NOTE: the station whose latest succeeded output a run of this station starts from
export const INPUT_STATIONS: Partial<Record<Station, AgentStation>> = {
  build: 'plan',
  review: 'build',
};

// NOTE: the station a ticket waits at while a gate of this kind is open
export const GATE_STATIONS: Record<GateKind, Station> = {
  plan_approval: 'plan',
  code_review: 'review',
};

export function isEnded(status: RunStatus): status is EndedRunStatus {
  const endedStatuses: readonly RunStatus[] = ENDED_RUN_STATUSES;
  const ended: boolean = endedStatuses.includes(status);

  return ended;
}

// NOTE: one record per run, that is one attempt of a station on the ticket; its id is the run_id
export const stationRecordSchema = z
  .object({
    id: z.uuid(),
    name: z.enum(STATIONS),
    status: z.enum(RUN_STATUSES),
    attempt: z.number().int().min(1),
  })
  .strict();

export type StationRecord = z.infer<typeof stationRecordSchema>;

// NOTE: the gate a ticket waits at, so a person can find its id to decide it
export const openGateSchema = z
  .object({ id: z.uuid(), kind: z.enum(GATE_KINDS), created: z.iso.datetime() })
  .strict();

export type OpenGate = z.infer<typeof openGateSchema>;

// NOTE: decided_by, decided and comment are null until the gate is decided
export const gateSchema = z
  .object({
    id: z.uuid(),
    ticket_id: z.uuid(),
    kind: z.enum(GATE_KINDS),
    status: z.enum(GATE_STATUSES),
    decided_by: z.string().nullable(),
    decided: z.iso.datetime().nullable(),
    comment: z.string().nullable(),
    created: z.iso.datetime(),
    modified: z.iso.datetime(),
  })
  .strict();

export type Gate = z.infer<typeof gateSchema>;

// NOTE: mirrors DecideGate in swagger.yaml, which already validated the body; parsing only narrows the type
export const decideGateSchema = z.object({
  status: z.enum(GATE_STATUSES).exclude(['open']),
  comment: z.string().optional(),
});

export type DecideGateInput = z.infer<typeof decideGateSchema>;

// NOTE: a pull request of the ticket's latest succeeded build run, as the ticket shows it
export const ticketPullRequestSchema = z
  .object({
    repo: z.string(),
    number: z.number().int().positive(),
    url: z.string(),
    merged: z.iso.datetime().nullable(),
    merge_error: z.string().nullable(),
  })
  .strict();

export type TicketPullRequest = z.infer<typeof ticketPullRequestSchema>;

// Do not use ZodObject as a type here, so ticketSchema keeps its full inferred type
export const ticketSchema = z
  .object({
    id: z.uuid(),
    key: z.string().regex(/^[A-Z]{2,10}-[0-9]+$/),
    title: z.string().min(1).max(300),
    description: z.string(),
    type: z.enum(TICKET_TYPES),
    status: z.enum(TICKET_STATUSES),
    origin: z.enum(TICKET_ORIGINS),
    risk: riskSchema.optional(),
    repositories: z.array(z.string()),
    tags: z.array(z.string()),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    dod: z.array(z.string()),
    project_id: z.uuid().optional(),
    pipeline_id: z.uuid(),
    user_id: z.string(),
    station: z.enum(STATIONS),
    stations: z.array(stationRecordSchema),
    pull_requests: z.array(ticketPullRequestSchema),
    artifacts: z.array(artifactSchema),
    gate: openGateSchema.nullable(),
    auto_approve: z.boolean(),
    config_version: z.number().int().nullable(),
    created: z.iso.datetime(),
    modified: z.iso.datetime(),
  })
  .strict();

export type Ticket = z.infer<typeof ticketSchema>;

// NOTE: a ticket as the list returns it, without its station records and its artifacts
export const ticketSummarySchema = ticketSchema.omit({ stations: true, artifacts: true });

export type TicketSummary = z.infer<typeof ticketSummarySchema>;

// NOTE: a ticket's own fields, without what other tables hold for it
export const ticketFieldsSchema = ticketSchema.omit({
  stations: true,
  pull_requests: true,
  artifacts: true,
});

export type TicketFields = z.infer<typeof ticketFieldsSchema>;

// NOTE: only narrows the type; swagger validated the filters, paginate reads page, limit and sort
export const ticketFiltersSchema = z.object({
  status: z.enum(TICKET_STATUSES).optional(),
  station: z.enum(STATIONS).optional(),
  risk: z.enum(RISK_LEVELS).optional(),
  tag: z.string().optional(),
  user_id: z.string().optional(),
  project_id: z.string().optional(),
});

export type TicketFilters = z.infer<typeof ticketFiltersSchema>;

export interface TicketList {
  metadata: {
    limit: number;
    page: number;
    total: number;
  };
  data: TicketSummary[];
}

// NOTE: mirrors CreateTicket in swagger.yaml, which already validated the body; parsing only narrows the type
export const createTicketSchema = ticketSchema
  .pick({
    title: true,
    description: true,
    type: true,
    origin: true,
    risk: true,
    repositories: true,
    tags: true,
    priority: true,
    dod: true,
    project_id: true,
  })
  .partial()
  .required({ title: true, description: true, origin: true, repositories: true, dod: true });

export type CreateTicketInput = z.infer<typeof createTicketSchema>;

// NOTE: mirrors AttachArtifact in swagger.yaml, which already validated the body; parsing only narrows the type
export const attachArtifactSchema = z.object({ id: z.string() });

export type AttachArtifactInput = z.infer<typeof attachArtifactSchema>;

// NOTE: created is false when the artifact was already attached to the ticket
export interface AttachedArtifact {
  artifact: Artifact;
  created: boolean;
}

// NOTE: the Kafka event that makes forge-controller deploy an agent; intake never runs as an agent
export const stationRequestedSchema = z
  .object({
    run_id: z.uuid(),
    ticket_id: z.uuid(),
    ticket_key: z.string(),
    station: z.enum(STATIONS).exclude(['intake']),
    agent_type: z.enum(AGENT_TYPES),
    attempt: z.number().int().min(1),
    repositories: z.array(z.string()),
  })
  .strict();

export type StationRequested = z.infer<typeof stationRequestedSchema>;

// NOTE: mirrors RunReport in swagger.yaml, which already validated the body. The output document is
// stored whole, so the agent can add fields without a change here.
export const runReportSchema = z
  .object({
    status: z.enum(RUN_STATUSES).exclude(['requested']),
    error: z.string().nullable().optional(),
  })
  .loose();

export type RunReportBody = z.infer<typeof runReportSchema>;

// NOTE: the part of a report's `result` forge saves; a result that is not an object carries none
export const reportedArtifactsSchema = z
  .object({ artifacts: z.array(createArtifactSchema).optional() })
  .loose();

export type ReportedArtifacts = z.infer<typeof reportedArtifactsSchema>;

// NOTE: what a run report changes: `output` is the agent's output document, `reason` why it did not succeed
export interface RunReport {
  status: Exclude<RunStatus, 'requested'>;
  output?: Record<string, unknown>;
  reason?: string;
}

// NOTE: agent results are free-form: a bad one fails the run, to be retried, rather than a 400

// NOTE: a review run's verdict on one pull request of the run
export const pullRequestReviewSchema = z
  .object({
    repo: z.string(),
    number: z.number().int().positive(),
    verdict: z.enum(REVIEW_VERDICTS),
  })
  .loose();

export type PullRequestReview = z.infer<typeof pullRequestReviewSchema>;

// NOTE: the verdict of a pull request of the run the review left out: not approved
export const MISSING_REVIEW_VERDICT: ReviewVerdict = 'request_changes';
// NOTE: how bad a verdict is; a pull request reviewed twice takes its worst
export const REVIEW_VERDICT_RANKS: Record<ReviewVerdict, number> = {
  approve: 0,
  comment: 1,
  request_changes: 2,
};

// NOTE: the part of a review run's output forge reads: one verdict per pull request
export const reviewOutputSchema = z
  .object({ result: z.object({ reviews: z.array(pullRequestReviewSchema) }).loose() })
  .loose();

// NOTE: a pull request a code run opened, as its output lists it
export const reportedPullRequestSchema = z
  .object({
    repo: z.string(),
    number: z.number().int().positive(),
    url: z.url({ protocol: /^https$/ }),
  })
  .loose();

export type ReportedPullRequest = z.infer<typeof reportedPullRequestSchema>;

// NOTE: the part of a code run's output forge reads: the pull requests it opened, one per repository
export const codeOutputSchema = z
  .object({ result: z.object({ pull_requests: z.array(reportedPullRequestSchema) }).loose() })
  .loose();

export type CodeOutput = z.infer<typeof codeOutputSchema>;

export type ReviewOutput = z.infer<typeof reviewOutputSchema>;

// NOTE: the risk any succeeded agent run may report; optional, and forge only ever raises with it
export const riskOutputSchema = z
  .object({
    result: z
      .object({ risk: z.object({ level: z.enum(RISK_LEVELS), reason: z.string() }).loose() })
      .loose(),
  })
  .loose();

export type RiskOutput = z.infer<typeof riskOutputSchema>;

// NOTE: whether a run sent result.risk at all, valid or not
export const riskSentSchema = z.object({ result: z.object({ risk: z.unknown() }).loose() }).loose();

export type RiskSent = z.infer<typeof riskSentSchema>;

// NOTE: the input of a plan run: what to do, built from the ticket
export interface PlanRunInput {
  task: string;
}

// NOTE: what a run starts from: a task, or the output document of the run it continues from
export type RunInput = PlanRunInput | Record<string, unknown>;

export type TicketState = Pick<Ticket, 'status' | 'station'>;

// NOTE: a run with its times, as the orchestrator reads it: it starts at `created`, and `modified` is
// when its status last moved
export interface Run extends StationRecord {
  created: number;
  modified: number;
}

// NOTE: a ticket inside an orchestrator transaction, locked or just created, with its runs' times
export interface PipelineTicket extends TicketFields {
  stations: Run[];
}

export type OverdueRun = Pick<Run, 'id'> & { ticket_id: string };

// NOTE: what the pipeline turns on for a risk level; every level must decide every step
export interface RiskPipeline {
  skipPlan: boolean;
  planApproval: boolean;
  codeReview: boolean;
}

export interface PipelineDefaults {
  MAX_ATTEMPTS: number;
  UNSET_RISK: RiskLevel;
  RISKS: Record<RiskLevel, RiskPipeline>;
}

export interface PipelineState {
  status: TicketStatus;
  station: Station;
  risk?: RiskLevel;
}

export type GateDecision = Exclude<GateStatus, 'open'>;

// NOTE: failures are the station's unsuccessful runs in a row, this one included
export interface RunEndedInput {
  type: 'run_ended';
  station: Station;
  status: EndedRunStatus;
  failures: number;
  verdicts?: readonly ReviewVerdict[];
}

export interface GateDecidedInput {
  type: 'gate_decided';
  kind: GateKind;
  decision: GateDecision;
}

export type PipelineInput =
  | { type: 'created' }
  | RunEndedInput
  | GateDecidedInput
  | { type: 'merged' }
  | { type: 'merge_failed' };

export type PipelineAction =
  | { type: 'request_run'; station: AgentStation }
  | { type: 'open_gate'; kind: GateKind }
  | { type: 'merge' }
  | { type: 'close_pull_requests' };

export interface Transition {
  state: PipelineState;
  actions: PipelineAction[];
}

// NOTE: a run just requested, with the agent station it was requested for
export interface RequestedRun extends Run {
  name: AgentStation;
}

// NOTE: `actions` are the move's actions: those that call out run after the commit
export interface Applied {
  ticket: Ticket;
  requested: RequestedRun[];
  actions: PipelineAction[];
}

// NOTE: what a log line needs of a ticket
export type LoggedTicket = Pick<Ticket, 'id' | 'key'>;

// NOTE: a pull request merged on GitHub, as its hook delivery reports it; merged_by is GitHub's login
export interface MergedPullRequest {
  delivery_id: string;
  repo: string;
  number: number;
  merged_by: string | null;
}

// NOTE: a pull request and its ticket, locked
export interface HeldPullRequest {
  ticket: PipelineTicket;
  pull: PullRequestRow;
}

// NOTE: the fields every log line about a ticket carries
export interface LogFields {
  context: RequestContext;
  ticket_id: string;
  ticket_key: string;
}

export interface DecidedGate {
  gate: Gate;
  applied: Applied;
}

// NOTE: an item of a stored `result.artifacts`: the report's item, with the id of the artifact it was saved as
export interface RunArtifact extends CreateArtifactInput {
  id: string;
}

// NOTE: what a run's row keeps of its reports; null or absent when it has none
export interface RunOutcome {
  output?: Record<string, unknown> | null;
  reason?: string | null;
}

// NOTE: a run as PATCH /v1/tickets/{id}/runs/{run_id} answers it (Run in swagger.yaml)
export interface RunResource extends StationRecord {
  ticket_id: string;
  error: string | null;
  result: Record<string, unknown> | null;
  created: string;
  modified: string;
}

export interface Recorded {
  run: RunResource;
  // NOTE: false when the report was a no-op: a repeat, an ended run or a cancelled ticket
  changed: boolean;
  applied?: Applied;
}

// NOTE: a report checked against the run's agent type, with what forge reads from a succeeded run
export interface CheckedReport {
  report: RunReport;
  verdicts?: ReviewVerdict[];
  pullRequests?: ReportedPullRequest[];
  risk?: Risk;
}

// NOTE: a run that ended, its checked report, and the ended status the retry rules see
export interface EndedRun {
  run: Run;
  checked: CheckedReport;
  status: EndedRunStatus;
}

// NOTE: runs created (requested) or started (running) before these times are overdue
export interface Cutoffs {
  requested: number;
  running: number;
}
