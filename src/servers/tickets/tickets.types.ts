import { FallbackReason, AiProvider, AiProblem } from '../ai-credentials/ai-credentials.types';
import { PullRequestChecks, CHECKS_STATUSES } from '../../integrations/github/github.types';
import { PullRequestRow, NewTicketRow } from '../../integrations/postgres/postgres.types';
import { FALLBACK_REASONS, PAYERS, Payer } from '../ai-credentials/ai-credentials.types';
import { artifactSummarySchema, ArtifactSummaryRow } from '../artifacts/artifacts.types';
import { TicketRow, GateRow, RunRow } from '../../integrations/postgres/postgres.types';
import { PullRequestReviews } from '../../integrations/github/github.types';
import { ArtifactSummary } from '../artifacts/artifacts.types';
import { RequestContext } from '../../middlewares/context';
import type { Pipelines } from '../../helpers/constants';
import { Pipeline } from '../pipeline/pipeline.types';
import { Effort } from '../models/models.types';
import { z } from 'zod';

export const TICKET_TYPES = ['feature', 'bug', 'chore', 'triage'] as const;
export const TICKET_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export const RISK_LEVELS = ['R0', 'R1', 'R2', 'R3'] as const;
export const TICKET_ORIGINS = ['ui', 'api', 'mcp', 'monitoring', 'import'] as const;
export const STATIONS = ['intake', 'plan', 'build', 'review', 'deploy'] as const;
export const RUN_STATUSES = ['requested', 'running', 'succeeded', 'incomplete', 'failed'] as const;
export const OPEN_RUN_STATUSES = ['requested', 'running'] as const;
export const ENDED_RUN_STATUSES = ['succeeded', 'incomplete', 'failed'] as const;
export const RUN_EVENT_TYPES = ['step', 'tool', 'error'] as const;
export const AGENT_TYPES = ['plan', 'code', 'review'] as const;
export const GATE_KINDS = ['plan_approval', 'ui_check', 'code_review', 'budget'] as const;
export const GATE_STATUSES = ['open', 'approved', 'rejected', 'changes_requested'] as const;
export const REVIEW_VERDICTS = ['approve', 'request_changes', 'comment'] as const;
// NOTE: a ticket still moving through the pipeline; its pull requests are not another run's to take
export const LIVE_TICKET_STATUSES = ['ready', 'in_progress', 'waiting'] as const;
export const TICKET_KEY: RegExp = /^[A-Z]{2,10}-[0-9]+$/;

export const TICKET_STATUSES = [
  'ready',
  'in_progress',
  'waiting',
  'done',
  'cancelled',
  'failed',
  'rolled_back',
] as const;

// NOTE: the statuses a person may set: in_progress starts a backlog ticket, cancelled cancels one
export const SETTABLE_STATUSES = ['in_progress', 'cancelled'] as const;
// NOTE: the statuses a ticket can be created at: ready saves it to the backlog, in_progress starts it
export const CREATE_STATUSES = ['ready', 'in_progress'] as const;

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
export type RunEventType = (typeof RUN_EVENT_TYPES)[number];
export type AgentType = (typeof AGENT_TYPES)[number];
export type GateKind = (typeof GATE_KINDS)[number];
export type GateStatus = (typeof GATE_STATUSES)[number];
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
// NOTE: missing is an unmerged pull request the review left out
export type JudgedVerdict = ReviewVerdict | 'missing';
export type RiskLevel = (typeof RISK_LEVELS)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];

// NOTE: the stations an agent runs, and the agent type that runs each; forge owns this mapping
export const STATION_AGENT_TYPES = {
  plan: 'plan',
  build: 'code',
  review: 'review',
} as const satisfies Partial<Record<Station, AgentType>>;

export type AgentStation = keyof typeof STATION_AGENT_TYPES;

// NOTE: the stations with runs: an agent's, and deploy, whose run is forge's own post to Slack
export type RunStation = AgentStation | 'deploy';

// NOTE: a run, one attempt of a station on the ticket, as the ticket lists it; its id is the run_id
export const runSummarySchema = z
  .object({
    id: z.uuid(),
    station: z.enum(STATIONS),
    status: z.enum(RUN_STATUSES),
    attempt: z.number().int().min(1),
    cost_usd: z.number().optional(),
    // NOTE: left out of a run requested while AI plans were off
    paid_by: z.enum(PAYERS).optional(),
    fallback_reason: z.enum(FALLBACK_REASONS).optional(),
    created: z.iso.datetime(),
    started: z.iso.datetime().optional(),
    finished: z.iso.datetime().optional(),
  })
  .strict();

export type RunSummary = z.infer<typeof runSummarySchema>;

// NOTE: the gate a ticket waits at, so a person can find its id to decide it
export const openGateSchema = z
  .object({ id: z.uuid(), kind: z.enum(GATE_KINDS), created: z.iso.datetime() })
  .strict();

export type OpenGate = z.infer<typeof openGateSchema>;

// NOTE: what names a pull request on GitHub
export const pullRequestKeySchema = z
  .object({ repository: z.string(), number: z.number() })
  .strict();

export type PullRequestKey = z.infer<typeof pullRequestKeySchema>;

// NOTE: decided_by and decided are left out until the gate is decided, comment when it has none, and pull_requests
// on all but an approved code_review
export const gateSchema = z
  .object({
    id: z.uuid(),
    ticket_id: z.uuid(),
    kind: z.enum(GATE_KINDS),
    status: z.enum(GATE_STATUSES),
    decided_by: z.string().optional(),
    decided: z.iso.datetime().optional(),
    comment: z.string().optional(),
    pull_requests: z.array(pullRequestKeySchema).optional(),
    created: z.iso.datetime(),
    modified: z.iso.datetime(),
  })
  .strict();

export type Gate = z.infer<typeof gateSchema>;

// NOTE: what the review rounds are counted from: a Run has its times as numbers, a RunSummary as ISO strings
export interface CountedRun extends Pick<RunSummary, 'station' | 'status'> {
  created: string | number;
}

export type CountedGate = Pick<Gate, 'kind' | 'status' | 'decided_by' | 'decided'>;

// NOTE: mirrors DecideGate in swagger.yaml, which already validated the body; parsing only narrows the type
export const decideGateSchema = z.object({
  status: z.enum(GATE_STATUSES).exclude(['open']),
  comment: z.string().optional(),
  pull_requests: z.array(pullRequestKeySchema).optional(),
  split: z.boolean().optional(),
});

export type DecideGateInput = z.infer<typeof decideGateSchema>;

// NOTE: where picked words are in the plan as forge-ui draws it: its parts, and the characters in their text
export const planAnchorSchema = z
  .object({ from: z.number(), start: z.number(), until: z.number(), end: z.number() })
  .strict();

export type PlanAnchor = z.infer<typeof planAnchorSchema>;

// NOTE: a comment on lines of a ticket's plan; `version` is the plan artifact's `modified` it was written on
export const planCommentSchema = z
  .object({
    id: z.uuid(),
    ticket_id: z.uuid(),
    artifact_id: z.uuid(),
    version: z.iso.datetime(),
    // NOTE: whether that is still the ticket's latest plan, so its lines are those of the plan people see
    current: z.boolean(),
    start_line: z.number(),
    end_line: z.number(),
    quote: z.string(),
    section: z.string().optional(),
    body: z.string(),
    anchor: planAnchorSchema.optional(),
    user_id: z.string(),
    sent: z.iso.datetime().optional(),
    gate_id: z.uuid().optional(),
    created: z.iso.datetime(),
    modified: z.iso.datetime(),
  })
  .strict();

export type PlanComment = z.infer<typeof planCommentSchema>;

// NOTE: as the database has it, which does not know the ticket's latest plan
export const storedPlanCommentSchema = planCommentSchema.omit({ current: true });

export type StoredPlanComment = z.infer<typeof storedPlanCommentSchema>;

// NOTE: what tells one text of a plan from another
export type PlanVersion = Pick<ArtifactSummary, 'id' | 'modified'>;

// NOTE: mirrors CreatePlanComment in swagger.yaml, which already validated the body; parsing only narrows the type
export const createPlanCommentSchema = planCommentSchema
  .pick({ artifact_id: true, start_line: true, body: true, anchor: true })
  .extend({
    version: z.string(),
    end_line: z.number().optional(),
    quote: z.string().optional(),
  });

export type CreatePlanCommentInput = z.infer<typeof createPlanCommentSchema>;

// NOTE: a comment ready to save: its lines checked, and its quote and section read from the plan
export type NewPlanComment = Omit<
  StoredPlanComment,
  'id' | 'sent' | 'gate_id' | 'created' | 'modified'
>;

// NOTE: mirrors UpdatePlanComment in swagger.yaml, which already validated the body; parsing only narrows the type
export const updatePlanCommentSchema = planCommentSchema.pick({ body: true });

export type UpdatePlanCommentInput = z.infer<typeof updatePlanCommentSchema>;

// NOTE: only narrows the type; swagger validated the filter
export const planCommentFiltersSchema = z.object({ sent: z.stringbool().optional() });

export type PlanCommentFilters = z.infer<typeof planCommentFiltersSchema>;

// NOTE: which comment a person changes, and who they are
export interface OwnPlanComment {
  id: string;
  ticket_id: string;
  user_id: string;
}

export interface PlanCommentList {
  metadata: { total: number };
  data: PlanComment[];
}

// NOTE: the comments already sent, and the plan the task shows, which their lines are judged against
export interface SentPlanComments {
  comments: StoredPlanComment[];
  shown?: PlanVersion;
}

// NOTE: the checks of a pull request as forge last read them; failed is empty unless the status is failed
export const checksSchema = z
  .object({
    status: z.enum(CHECKS_STATUSES),
    failed: z.array(z.object({ name: z.string(), url: z.string().optional() }).strict()),
  })
  .strict();

export type Checks = z.infer<typeof checksSchema>;

// NOTE: a pull request of the ticket's latest succeeded build run, or merged before it, as the ticket shows it
export const ticketPullRequestSchema = z
  .object({
    repository: z.string(),
    number: z.number().int().positive(),
    url: z.string(),
    merged: z.iso.datetime().optional(),
    merge_error: z.string().optional(),
    // NOTE: the base branch it conflicts with
    conflicts_with: z.string().optional(),
    checks: checksSchema.optional(),
  })
  .strict();

export type TicketPullRequest = z.infer<typeof ticketPullRequestSchema>;

// NOTE: the ticket's pipeline: its id, and the sha256 and schema version of the file its copy came from
export const ticketPipelineSchema = z
  .object({ id: z.uuid(), config: z.string(), version: z.number() })
  .strict();

export type TicketPipeline = z.infer<typeof ticketPipelineSchema>;

// NOTE: a ticket as another one names it: one it waits for, or one that waits for it
export const linkedTicketSchema = z
  .object({
    id: z.uuid(),
    key: z.string().regex(TICKET_KEY),
    title: z.string().min(1).max(300),
    station: z.enum(STATIONS),
    status: z.enum(TICKET_STATUSES),
  })
  .strict();

export type LinkedTicket = z.infer<typeof linkedTicketSchema>;

// NOTE: the epic of a task; parts_total is the highest part_number among its tasks, so a deleted one still counts
export const ticketParentSchema = z
  .object({
    id: z.uuid(),
    key: z.string().regex(TICKET_KEY),
    title: z.string().min(1).max(300),
    status: z.enum(TICKET_STATUSES),
    parts_total: z.number().int(),
  })
  .strict();

export type TicketParent = z.infer<typeof ticketParentSchema>;

// NOTE: of the tasks an epic has now; cost_usd is theirs and the epic's own
export const partsProgressSchema = z
  .object({
    total: z.number().int(),
    done: z.number().int(),
    cancelled: z.number().int(),
    running: z.number().int(),
    needs_person: z.number().int(),
    cost_usd: z.number(),
  })
  .strict();

export type PartsProgress = z.infer<typeof partsProgressSchema>;

export type EndedParts = Pick<PartsProgress, 'total' | 'done' | 'cancelled'>;

// NOTE: a part of the plan that waits for its approval, before it is a task
export const proposedPartSchema = z
  .object({
    number: z.number().int(),
    title: z.string(),
    repositories: z.array(z.string()),
    waits_for: z.array(z.number().int()),
    start_by_hand: z.boolean(),
  })
  .strict();

export type ProposedPart = z.infer<typeof proposedPartSchema>;

// NOTE: a task as its epic shows it; waits_for has the numbers of the epic's own tasks alone
export const ticketPartSchema = proposedPartSchema
  .extend({
    id: z.uuid(),
    key: z.string().regex(TICKET_KEY),
    status: z.enum(TICKET_STATUSES),
    station: z.enum(STATIONS),
    needs_person: z.boolean(),
  })
  .strict();

export type TicketPart = z.infer<typeof ticketPartSchema>;

// NOTE: not typed as ZodObject, so ticketSchema keeps its full inferred type
export const ticketSchema = z
  .object({
    id: z.uuid(),
    key: z.string().regex(TICKET_KEY),
    title: z.string().min(1).max(300),
    description: z.string(),
    type: z.enum(TICKET_TYPES),
    status: z.enum(TICKET_STATUSES),
    origin: z.enum(TICKET_ORIGINS),
    risk: riskSchema.optional(),
    // NOTE: the GitHub organization the ticket belongs to: its login in lower case, the owner of every repository
    organization: z.string(),
    repositories: z.array(z.string()),
    tags: z.array(z.string()),
    priority: z.enum(TICKET_PRIORITIES).optional(),
    dod: z.array(z.string()),
    project_id: z.uuid().optional(),
    pipeline: ticketPipelineSchema,
    user_id: z.string(),
    station: z.enum(STATIONS),
    runs: z.array(runSummarySchema),
    pull_requests: z.array(ticketPullRequestSchema),
    artifacts: z.array(artifactSummarySchema),
    gate: openGateSchema.optional(),
    gates: z.array(gateSchema),
    waits_for: z.array(linkedTicketSchema),
    waited_for_by: z.array(linkedTicketSchema),
    // NOTE: of a task alone; start_by_hand is left out when false
    parent: ticketParentSchema.optional(),
    part_number: z.number().int().optional(),
    start_by_hand: z.boolean().optional(),
    // NOTE: of an epic alone
    parts_paused: z.boolean().optional(),
    parts_progress: partsProgressSchema.optional(),
    parts: z.array(ticketPartSchema).optional(),
    // NOTE: only while the plan that has them waits for its approval
    proposed_parts: z.array(proposedPartSchema).optional(),
    auto_approve: z.boolean(),
    rank: z.number(),
    cost_usd: z.number(),
    created: z.iso.datetime(),
    modified: z.iso.datetime(),
  })
  .strict();

export type Ticket = z.infer<typeof ticketSchema>;

// NOTE: a ticket as the list returns it, without its runs, its gates, its artifacts and its tasks
export const ticketSummarySchema = ticketSchema.omit({
  runs: true,
  artifacts: true,
  gates: true,
  parts: true,
});

export type TicketSummary = z.infer<typeof ticketSummarySchema>;

// NOTE: a ticket that has an artifact, as GET /v1/artifacts/:id shows it
export const artifactTicketSchema = linkedTicketSchema;

export type ArtifactTicket = z.infer<typeof artifactTicketSchema>;

export type ArtifactTicketRow = Pick<TicketRow, keyof ArtifactTicket>;

// NOTE: a ticket's own fields, without what other tables hold for it
export const ticketFieldsSchema = ticketSchema.omit({
  runs: true,
  gates: true,
  pull_requests: true,
  artifacts: true,
  waits_for: true,
  waited_for_by: true,
  parent: true,
  part_number: true,
  start_by_hand: true,
  parts_paused: true,
  parts_progress: true,
  parts: true,
  proposed_parts: true,
  cost_usd: true,
});

export type TicketFields = z.infer<typeof ticketFieldsSchema>;

// NOTE: only narrows the type; swagger validated the filters, paginate reads page, limit and sort
export const ticketFiltersSchema = z.object({
  key: z.string().optional(),
  status: z.enum(TICKET_STATUSES).optional(),
  station: z.enum(STATIONS).optional(),
  risk: z.enum(RISK_LEVELS).optional(),
  tag: z.string().optional(),
  user_id: z.string().optional(),
  project_id: z.string().optional(),
  organization: z.string().optional(),
});

export type TicketFilters = z.infer<typeof ticketFiltersSchema>;

export interface TicketPage {
  data: TicketSummary[];
  total: number;
}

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
    organization: true,
    repositories: true,
    tags: true,
    priority: true,
    dod: true,
    project_id: true,
  })
  .partial()
  .required({ title: true, description: true, origin: true, dod: true })
  .extend({
    status: z.enum(CREATE_STATUSES).optional(),
    waits_for: z.array(z.string()).optional(),
    start_anyway: z.boolean().optional(),
  });

export type CreateTicketInput = z.infer<typeof createTicketSchema>;

// NOTE: mirrors UpdateTicket in swagger.yaml, which already validated the body; parsing only narrows the type
export const updateTicketSchema = ticketSchema
  .pick({
    title: true,
    description: true,
    type: true,
    risk: true,
    repositories: true,
    tags: true,
    priority: true,
    dod: true,
    rank: true,
  })
  .partial()
  .extend({
    status: z.enum(SETTABLE_STATUSES).optional(),
    waits_for: z.array(z.string()).optional(),
    start_anyway: z.boolean().optional(),
    parts_paused: z.boolean().optional(),
  });

export type UpdateTicketInput = z.infer<typeof updateTicketSchema>;

export type SettableStatus = (typeof SETTABLE_STATUSES)[number];

// NOTE: the fields a PATCH writes on the ticket's row, without the status change it asks for and the links
export type TicketEdit = Omit<UpdateTicketInput, 'status' | 'waits_for' | 'start_anyway'>;

// NOTE: `applied` is the status change, when the PATCH asked for one
export interface UpdatedTicket {
  ticket: Ticket;
  applied?: Applied;
  // NOTE: the ticket as it was before the PATCH, for its log line
  previous: PipelineTicket;
}

// NOTE: what an ignored report can still fill in on its run (TicketsModel.fillRun)
export type LateFields = Pick<RunReport, 'job_name' | 'paid_by'> & RunUsage;

// NOTE: a stored run with its output and reason, as toResource reads them
export interface StoredRun {
  run: Run;
  outcome: RunOutcome;
}

// NOTE: pull requests a run reported after its ticket was cancelled, in the ticket's repositories
export interface LatePullRequests {
  ticket: LoggedTicket;
  pulls: ReportedPullRequest[];
  // NOTE: the late report's output, kept on the run so a repeat of it is skipped
  output: Record<string, unknown>;
}

// NOTE: mirrors AttachArtifact in swagger.yaml, which already validated the body; parsing only narrows the type
export const attachArtifactSchema = z.object({ id: z.string() });

export type AttachArtifactInput = z.infer<typeof attachArtifactSchema>;

// NOTE: created is false when the artifact was already attached to the ticket
export interface AttachedArtifact {
  artifact: ArtifactSummary;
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
    // NOTE: picks the organization's own GitHub App, docs and MCP servers in the agent's Job
    organization: z.string(),
    // NOTE: only of a run on an AI plan: what its pod gets the token with
    run_code: z.string().optional(),
    // NOTE: of every run while AI_CREDENTIALS_KEY is set: what its pod gets its MCP servers with
    mcp_code: z.string().optional(),
  })
  .strict();

export type StationRequested = z.infer<typeof stationRequestedSchema>;

// NOTE: the query of GET /v1/controller/runs, which swagger.yaml validated: the ids of the runs the controller has
export const controllerRunFiltersSchema = z.object({ running: z.string().optional() });

export type ControllerRunFilters = z.infer<typeof controllerRunFiltersSchema>;

// NOTE: what the controller asks for with RUN_QUEUE=poll: the runs to start, and those of its own that ended
export interface ControllerRuns {
  requested: StationRequested[];
  ended: string[];
}

// NOTE: mirrors RunReport in swagger.yaml; stored whole, so the agent can add fields without a change here
export const runReportSchema = z
  .object({
    status: z.enum(RUN_STATUSES).exclude(['requested']),
    error: z.string().optional(),
    job_name: z.string().optional(),
    // NOTE: any shape: readUsage keeps the fields that fit and skips the rest, so a bad one is never a 400
    usage: z.unknown().optional(),
  })
  .loose();

export type RunReportBody = z.infer<typeof runReportSchema>;

// NOTE: the part of a report's `result` forge saves, each the id of an artifact; a result that is not an object carries none
export const reportedArtifactsSchema = z
  .object({ artifacts: z.array(attachArtifactSchema).optional() })
  .loose();

export type ReportedArtifacts = z.infer<typeof reportedArtifactsSchema>;

// NOTE: the columns a report's usage fills in; cost_usd is the usage's cost
export type RunUsage = Partial<
  Pick<
    RunRow,
    | 'model'
    | 'input_tokens'
    | 'output_tokens'
    | 'reasoning_tokens'
    | 'cache_read_tokens'
    | 'cache_write_tokens'
    | 'cost_usd'
  >
>;

// NOTE: what a run report changes: `output` is the agent's output document, `reason` why it did not succeed
export interface RunReport extends RunUsage {
  status: Exclude<RunStatus, 'requested'>;
  output?: Record<string, unknown>;
  reason?: string;
  // NOTE: why the AI plan could not pay for the run
  fallback_reason?: FallbackReason;
  // NOTE: set by forge when LiteLLM paid for a run meant for the plan
  paid_by?: Payer;
  job_name?: string;
  // NOTE: forge's clock: started on the report that starts the run, finished on the one that ends it
  started?: number;
  finished?: number;
}

export type RunTimes = Pick<RunReport, 'started' | 'finished'>;

// NOTE: a problem of the creator's plan, as a run showed it; before is when that run began to use the token
export interface PlanProblem {
  provider: AiProvider;
  before: number;
  problem: AiProblem | null;
}

// NOTE: mirrors ReportedReview in swagger.yaml; parsing fails only when the result does not have it
export const pullRequestReviewSchema = z.object({
  repository: z.string(),
  number: z.number(),
  verdict: z.enum(REVIEW_VERDICTS),
});

export type PullRequestReview = z.infer<typeof pullRequestReviewSchema>;

// NOTE: the part of a review run's output forge reads: one verdict per pull request
export const reviewOutputSchema = z
  .object({ result: z.object({ reviews: z.array(pullRequestReviewSchema) }).loose() })
  .loose();

// NOTE: a pull request a build run opened, as its output lists it
export const reportedPullRequestSchema = z.object({
  repository: z.string(),
  number: z.number(),
  url: z.string(),
});

export type ReportedPullRequest = z.infer<typeof reportedPullRequestSchema>;

// NOTE: the part of a build run's output forge reads: the pull requests it opened, one per repository
export const codeOutputSchema = z
  .object({ result: z.object({ pull_requests: z.array(reportedPullRequestSchema) }).loose() })
  .loose();

export type CodeOutput = z.infer<typeof codeOutputSchema>;

export type ReviewOutput = z.infer<typeof reviewOutputSchema>;

// NOTE: the risk any succeeded agent run may report; optional, and forge only ever raises with it
export const riskOutputSchema = z
  .object({
    result: z
      .object({ risk: z.object({ level: z.enum(RISK_LEVELS), reason: z.string() }) })
      .loose(),
  })
  .loose();

export type RiskOutput = z.infer<typeof riskOutputSchema>;

// NOTE: the repositories a succeeded plan run may report; optional, and they replace the ticket's
export const repositoriesOutputSchema = z
  .object({ result: z.object({ repositories: z.array(z.string()) }).loose() })
  .loose();

export type RepositoriesOutput = z.infer<typeof repositoriesOutputSchema>;

// NOTE: the parts a succeeded plan run may report, of any shape: planPartsSchema tells whether they fit
export const partsOutputSchema = z
  .object({ result: z.object({ parts: z.unknown().optional() }).loose() })
  .loose();

export type PartsOutput = z.infer<typeof partsOutputSchema>;

// NOTE: a part of a plan, numbered by its place from 1. The contract leaves these limits out on purpose: a bad part fails
// the run, never the request
export const planPartSchema = z
  .object({
    title: ticketSchema.shape.title,
    description: z.string().min(1),
    done: z
      .array(z.string())
      .refine((items) => items.some((item) => item.length), 'has no item with a text'),
    repositories: z.array(z.string().min(1)).min(1),
    waits_for: z.array(z.number()).default([]),
    start_by_hand: z.boolean().default(false),
  })
  .loose();

export const planPartsSchema = z.array(planPartSchema);

export type PlanPart = z.infer<typeof planPartSchema>;

// NOTE: what the rules between parts compare, with the repositories in lower case and each once
export interface CheckedPart extends Pick<PlanPart, 'waits_for'> {
  repositories: Set<string>;
}

// NOTE: the parts of a stored plan as a ticket shows them; a plan from before the check may hold any value there
export const storedPartsSchema = z
  .array(
    planPartSchema
      .pick({ title: true, repositories: true, start_by_hand: true })
      .extend({ waits_for: z.array(z.number().int()).default([]) })
      .strip(),
  )
  .min(1);

export type StoredParts = z.infer<typeof storedPartsSchema>;

export type PartsRule =
  | 'count'
  | 'shape'
  | 'repository_outside_plan'
  | 'repository_unused'
  | 'waits_for'
  | 'unordered_repository';

// NOTE: the first rule a plan's parts break, for the log; part is the number of the part to blame, when one is
export interface PartsProblem {
  rule: PartsRule;
  part?: number;
  detail: string;
}

// NOTE: the ticket as a run's task takes it: one text per ticket placeholder
export type TicketValues = Record<(typeof Pipelines.TICKET_PLACEHOLDERS)[number], string>;

// NOTE: what a task's changes take: the ticket, and the decisions that asked for changes
export type ChangesValues = TicketValues &
  Record<(typeof Pipelines.CHANGES_PLACEHOLDERS)[number], string>;

// NOTE: the run's own values, which an agent's system prompt and every brief take
export type RunValues = Record<(typeof Pipelines.RUN_PLACEHOLDERS)[number], string>;

// NOTE: every value forge fills in a station brief, so a new placeholder stops compiling until it is filled
export type StationValues = RunValues &
  Record<(typeof Pipelines.BLOCK_PLACEHOLDERS)[number], string>;

// NOTE: a check or an advisor of a run, and what it runs on; a value nothing sets is left out
export interface RunSubagent {
  name: string;
  model?: string;
  effort?: Effort;
}

// NOTE: who the agent is and what to do in this run; model and effort are the worker's, left out when nothing sets them
export interface RunInstructions {
  model?: string;
  effort?: Effort;
  context: RunContext;
  task: string;
  system_prompt: string;
  subagents: RunSubagent[];
}

// NOTE: what a run reads besides its task; a field with nothing is left out
export interface RunContext {
  ticket: ContextTicket;
}

// NOTE: the ticket cut down to what a run reads; pull_requests and artifacts are left out until it has one
export interface ContextTicket extends Pick<
  Ticket,
  'id' | 'key' | 'organization' | 'type' | 'priority' | 'risk' | 'tags' | 'repositories'
> {
  pull_requests?: ContextPullRequest[];
  artifacts?: ContextArtifact[];
}

// NOTE: an artifact without its content, which GET /v1/artifacts/:id reads
export type ContextArtifact = Pick<ArtifactSummary, 'id' | 'type' | 'name'>;

export type ContextPullRequest = Omit<TicketPullRequest, 'merge_error' | 'checks'>;

export type TicketState = Pick<Ticket, 'status' | 'station'>;

// NOTE: a run's usage as the API answers it, under the names the report sends
export interface RunUsageRecord {
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  reasoning_tokens?: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cost?: number;
}

// NOTE: a run starts at created, and modified is when its status last moved
export interface Run extends Omit<RunSummary, 'created' | 'started' | 'finished'> {
  job_name?: string;
  usage?: RunUsageRecord;
  started?: number;
  finished?: number;
  token_given?: number;
  created: number;
  modified: number;
}

// NOTE: a ticket inside a TicketsService transaction, locked or just created, with its runs' times
export interface PipelineTicket extends TicketFields {
  runs: Run[];
  // NOTE: the pipeline stamped at submit, and again when it leaves the backlog
  copy: Pipeline;
  // NOTE: left out until a budget gate is approved; the cap is the higher of it and BUDGET_TICKET_CAP_USD
  cost_cap_usd?: number;
  // NOTE: the epic it is a task of; left out for any other ticket
  parent_id?: string;
  // NOTE: the build runs in a row that were asked to fix failed checks
  checks_rounds: number;
}

// NOTE: what makes a new ticket a task of an epic; never on createTicketSchema, as only a split sets it
export type NewPart = Pick<NewTicketRow, 'parent_id' | 'part_number' | 'start_by_hand'>;

export type OverdueRun = Pick<Run, 'id'> & { ticket_id: string };

// NOTE: what the pipeline turns on for a risk level; every level must decide every step
export interface RiskPipeline {
  planApproval: boolean;
  uiCheck: boolean;
  codeReview: boolean;
}

// NOTE: what pays for a run, and why the creator's plan does not when it could have
export interface StationPayer {
  paid_by: Payer;
  fallback_reason?: FallbackReason;
}

export type StationPayers = Record<AgentStation, StationPayer>;

// NOTE: pipeline and maxAttempts are read from the ticket's own pipeline, for its risk
export interface PipelineState {
  status: TicketStatus;
  station: Station;
  risk?: RiskLevel;
  pipeline: RiskPipeline;
  maxAttempts: number;
  // NOTE: the ticket's spend has reached its cap, so a new run waits at a budget gate
  overCap: boolean;
  // NOTE: whether another build run may fix failed checks: rounds are left, and the ticket's own pipeline words the task
  canFixChecks: boolean;
  // NOTE: whether a person must look at the screenshots before review; only ever true while the ticket awaits its checks
  needsUiCheck: boolean;
  // NOTE: what would pay for each station's next run; none while AI plans are off
  payers?: StationPayers;
  // NOTE: whether a merged ticket is posted to Slack before it is done
  postsToSlack: boolean;
  // NOTE: a task of an epic, whose plan is the epic's, so it starts at build
  hasParent: boolean;
  // NOTE: whether the ticket's latest plan has parts, so a person decides about a split; only ever true at plan
  proposesParts: boolean;
}

export type GateDecision = Exclude<GateStatus, 'open'>;

// NOTE: failures are the station's unsuccessful runs in a row, this one included
export interface RunEndedInput {
  type: 'run_ended';
  station: Station;
  status: EndedRunStatus;
  failures: number;
  verdicts?: readonly JudgedVerdict[];
  // NOTE: of a review run only: a pull request to merge has no checks at all
  unchecked?: boolean;
  // NOTE: of a succeeded review run only: another build run may fix what it refused, as rounds are left
  canFixReview?: boolean;
}

export type ReviewFacts = Pick<RunEndedInput, 'unchecked' | 'canFixReview'>;

// NOTE: passed also when there are none: onReviewed is what stops an R0 ticket then
// closed: a person closed or merged one on GitHub meanwhile, so a person decides
export type ChecksResult = 'passed' | 'failed' | 'timed_out' | 'closed';

export interface ChecksEndedInput {
  type: 'checks_ended';
  result: ChecksResult;
}

export interface GateDecidedInput {
  type: 'gate_decided';
  kind: GateKind;
  decision: GateDecision;
  // NOTE: of an approved plan with parts only: whether each part becomes a task
  split?: boolean;
}

// NOTE: every task of an epic is done or cancelled, at least one of them done unless the outcome is cancelled
export interface PartsEndedInput {
  type: 'parts_ended';
  outcome: 'done' | 'cancelled';
}

// NOTE: the inputs a person causes: a ticket created or started, a stopped one tried again, and one cancelled
export type PersonInput = { type: 'created' } | RetriedInput | { type: 'cancelled' };

// NOTE: refused: it stopped as its review did not approve, not as a run went wrong
export interface RetriedInput {
  type: 'retried';
  refused: boolean;
}

// NOTE: the inputs forge finds itself: at GitHub, or in the tasks of an epic
export type ForgeInput =
  ChecksEndedInput | PartsEndedInput | { type: 'merged' } | { type: 'merge_failed' };

// NOTE: the inputs of the station a ticket is at: its run ended, or its gate was decided
export type StationInput = RunEndedInput | GateDecidedInput;

export type PipelineInput = PersonInput | StationInput | ForgeInput;

export interface RequestRunAction {
  type: 'request_run';
  station: AgentStation;
}

// NOTE: the actions that write rows in the move's transaction and request no run
export type RunlessAction =
  | { type: 'open_gate'; kind: GateKind }
  // NOTE: an approved budget gate gives the ticket another BUDGET_TICKET_CAP_USD from its spend now
  | { type: 'raise_cap' }
  // NOTE: one task per part of the approved plan
  | { type: 'create_parts' };

export type PipelineAction =
  | RequestRunAction
  | RunlessAction
  | { type: 'merge' }
  | { type: 'close_pull_requests' }
  // NOTE: a run of the deploy station, by forge itself
  | { type: 'post_to_slack' };

// NOTE: the ticket's spend and the cap it is held at, read only while BUDGET_TICKET_CAP_USD is set
export interface TicketBudget {
  cost_usd: number;
  cap_usd: number;
}

// NOTE: the state a move is decided from, and the budget its overCap was read from
export interface BudgetedState {
  state: PipelineState;
  budget?: TicketBudget;
}

// NOTE: a move as it is saved, without the pipeline rules and the budget it was decided by
export type MovedState = Omit<
  PipelineState,
  | 'pipeline'
  | 'maxAttempts'
  | 'overCap'
  | 'canFixChecks'
  | 'needsUiCheck'
  | 'payers'
  | 'postsToSlack'
  | 'hasParent'
  | 'proposesParts'
>;

export interface Transition {
  state: PipelineState;
  actions: PipelineAction[];
}

// NOTE: a run just requested: of an agent, or forge's own at deploy
export interface RequestedRun extends Run {
  station: RunStation;
}

// NOTE: what the message that starts an agent says of the run's ticket
export type StartedTicket = Pick<Ticket, 'id' | 'key' | 'repositories' | 'organization'>;

// NOTE: a run that is requested and has not started, with its ticket
export interface WaitingRun {
  run: Run;
  ticket: StartedTicket;
}

export interface WaitingRow {
  run: RunColumns;
  ticket: Pick<TicketRow, 'id' | 'key' | 'repositories' | 'organization'>;
}

// NOTE: `actions` are the move's actions: those that call out run after the commit
export interface Applied {
  ticket: Ticket;
  requested: RequestedRun[];
  actions: PipelineAction[];
}

// NOTE: what a log line needs of a ticket
export type LoggedTicket = Pick<Ticket, 'id' | 'key'>;

// NOTE: a pull request merged on GitHub, as the hook or the sweep finds it; merged_by is GitHub's login
export interface MergedPullRequest {
  repository: string;
  number: number;
  merged_by: string | null;
}

export interface MergedDelivery extends MergedPullRequest {
  delivery_id: string;
}

// NOTE: an unmerged pull request with its reviews, as GitHub was just read
export interface ReviewedPullRequest extends PullRequestReviews {
  pull: PullRequestRow;
}

// NOTE: what a gate is decided as, and who by: a user's id, or github:<login>
export interface ReviewDecision {
  input: DecideGateInput;
  decidedBy: string;
}

// NOTE: what tells whether a merge of the ticket is pending
export interface MergingTicket {
  status: TicketStatus;
  station: Station;
  runs: Pick<Run, 'status'>[];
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

// NOTE: a pull request with its checks as GitHub has them now
export interface CheckedPullRequest {
  pull: PullRequestRow;
  checks: PullRequestChecks;
}

// NOTE: objection is why the reviews on GitHub stop the merge, left undefined when they do not
export interface ChecksForMerge extends PullRequestChecks {
  objection?: string;
}

// NOTE: a ticket's build whose checks forge waits for, read outside the ticket's lock; checked is left out when GitHub could not be read
export interface AwaitedChecks {
  ticketId: string;
  runId: string;
  checked?: CheckedPullRequest[];
}

export interface DecidedGate {
  gate: Gate;
  applied: Applied;
}

// NOTE: an item of a stored `result.artifacts`: the attached artifact, never its content
export type RunArtifact = Pick<ArtifactSummary, 'id' | 'type' | 'name'>;

// NOTE: what a run's row keeps of its reports; null or absent when it has none
export interface RunOutcome {
  output?: Record<string, unknown> | null;
  reason?: string | null;
}

// NOTE: a run as GET and PATCH /v1/tickets/{id}/runs/{run_id} answer it (Run in swagger.yaml)
export interface RunResource extends RunSummary {
  ticket_id: string;
  error?: string;
  result?: Record<string, unknown>;
  summary?: string;
  job_name?: string;
  usage?: RunUsageRecord;
  started?: string;
  finished?: string;
  created: string;
  modified: string;
}

// NOTE: a ticket's runs, oldest first; not paged, as a ticket has a handful
export interface RunList {
  data: RunSummary[];
}

// NOTE: the query of GET /v1/tickets/{id}/runs, which swagger.yaml validated
export const runFiltersSchema = z.object({ station: z.enum(STATIONS).optional() });

export type RunFilters = z.infer<typeof runFiltersSchema>;

// NOTE: one thing a run's agent did; for a tool, and an error of a call, the first word of `text` is the tool's name
export const runEventSchema = z.object({
  seq: z.number(),
  time: z.string(),
  type: z.enum(RUN_EVENT_TYPES),
  text: z.string(),
});

export type RunEvent = z.infer<typeof runEventSchema>;

// NOTE: mirrors RunEventBatch in swagger.yaml, which already validated the body; parsing only narrows the type
export const runEventBatchSchema = z.object({ events: z.array(runEventSchema) });

export type RunEventBatch = z.infer<typeof runEventBatchSchema>;

// NOTE: the query of GET /v1/tickets/{id}/runs/{run_id}/events, which swagger.yaml validated
export const runEventFiltersSchema = z.object({ after: z.coerce.number().default(0) });

export type RunEventFilters = z.infer<typeof runEventFiltersSchema>;

// NOTE: not paged, as a run has at most 5000; kept_days is RUN_EVENTS_TTL_DAYS
export interface RunEventList {
  data: RunEvent[];
  has_events: boolean;
  kept_days: number;
}

// NOTE: what a run's row tells of its log; has_events stays true after the sweep deleted them
export type RunLog = Pick<RunRow, 'finished' | 'has_events'>;

export type RunReportedFields = Pick<RunResource, 'error' | 'result' | 'summary'>;

export type RunTimeFields = Pick<RunResource, 'started' | 'finished'>;

// NOTE: an open ticket and its run that no pod reported on yet
export interface OpenedRun {
  ticket: Ticket;
  run: RunSummary;
}

export interface Recorded {
  run: RunResource;
  // NOTE: false when the report was a no-op: a repeat, an ended run or a cancelled ticket
  changed: boolean;
  applied?: Applied;
  late?: LatePullRequests;
}

// NOTE: a report checked against the run's agent type, with what forge reads from a succeeded run
export interface CheckedReport {
  report: RunReport;
  verdicts?: JudgedVerdict[];
  pullRequests?: ReportedPullRequest[];
  repositories?: string[];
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
  // NOTE: undefined while the budget holds requested runs: only those on an AI plan are overdue then
  requested: number | undefined;
  requestedOnPlan: number;
  running: number;
  // NOTE: of forge's own posts to Slack, which take seconds
  posting: number;
}

// NOTE: a run's row as the model reads it: its documents only where they are needed
export type RunColumns = Omit<
  RunRow,
  'ticket_id' | 'ticket_key' | 'output' | 'reason' | 'has_events'
>;

// NOTE: a ticket's row as the model reads it: the config and version of its pipeline copy, not the copy
export type TicketColumns = Omit<TicketRow, 'pipeline'> & {
  pipeline_config: string;
  pipeline_version: number;
};

// NOTE: without the columns that make a ticket an epic or a task
export type OwnTicketColumns = Omit<
  TicketColumns,
  'parent_id' | 'part_number' | 'start_by_hand' | 'parts_paused'
>;

// NOTE: a ticket's row as the locked read takes it, with its pipeline copy
export type LockedTicketColumns = TicketColumns & Pick<TicketRow, 'pipeline'>;

export interface TicketWithGate {
  ticket: TicketColumns;
  gate: GateRow | null;
}

// NOTE: cost_usd is the sum over the ticket's runs, 0 when none has a cost
export interface CostedTicket extends TicketWithGate {
  cost_usd: number;
}

export type TicketCost = Pick<CostedTicket, 'cost_usd'>;

export interface CountedTicket extends CostedTicket {
  total: number;
}

// NOTE: an artifact row of a join with ticket_artifacts, without its content
export interface JoinedArtifact {
  artifact: ArtifactSummaryRow;
}

// NOTE: a pull request row of a join with tickets
export interface JoinedPullRequest {
  pull_requests: PullRequestRow;
}

// NOTE: a ticket at the other end of a link, with the id of the ticket whose link it is
export interface LinkRow {
  ticket_id: string;
  linked: ArtifactTicketRow;
}

// NOTE: the links of a page of tickets, both ways
export interface TicketLinks {
  waits_for: LinkRow[];
  waited_for_by: LinkRow[];
}

// NOTE: parts_paused is the epic's; a wait's part_number is null for a ticket outside the epic
const partRowSchema = ticketPartSchema.omit({ waits_for: true, needs_person: true }).extend({
  epic_id: z.uuid(),
  parts_paused: z.boolean(),
  cost_usd: z.number(),
  waits: z.array(
    z.object({ status: z.enum(TICKET_STATUSES), part_number: z.number().int().nullable() }),
  ),
});

export const partRowsSchema = z.array(partRowSchema);

export type PartRow = z.infer<typeof partRowSchema>;

// NOTE: the epic of a task
export interface ParentRow extends Pick<TicketRow, 'id' | 'key' | 'title' | 'status'> {
  parts_total: number | null;
}

// NOTE: the parts of a ticket's latest succeeded plan run, as the agent sent them; null when it sent none
export interface ProposedRow {
  ticket_id: string | null;
  parts: unknown;
}

// NOTE: the epics and the proposed parts of the tickets of a page, read for all of them at once
export interface TicketFamily {
  parents: ParentRow[];
  proposed: ProposedRow[];
}

// NOTE: the fields only a task or a ticket at its plan gate has
export type FamilyFields = Pick<
  TicketSummary,
  'parent' | 'part_number' | 'start_by_hand' | 'proposed_parts'
>;

// NOTE: the fields only an epic has, which the service adds to what the model reads
export type EpicFields = Pick<TicketSummary, 'parts_paused' | 'parts_progress'>;

// NOTE: the id of a webhook delivery an insert saved
export interface SavedDelivery {
  id: string;
}

// NOTE: the id of a ticket fillOrganization gave its organization
export interface FilledTicket {
  id: string;
}
