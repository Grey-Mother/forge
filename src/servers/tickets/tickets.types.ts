import { z } from 'zod';

export const TICKET_TYPES = ['feature', 'bug', 'chore', 'triage'] as const;
export const TICKET_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export const RISK_LEVELS = ['R0', 'R1', 'R2', 'R3'] as const;
export const TICKET_ORIGINS = ['ui', 'api', 'mcp', 'monitoring', 'import'] as const;
export const STATIONS = ['intake', 'plan', 'build', 'review', 'deploy'] as const;
export const RUN_STATUSES = ['requested', 'running', 'succeeded', 'incomplete', 'failed'] as const;
export const ENDED_RUN_STATUSES = ['succeeded', 'incomplete', 'failed'] as const;
export const AGENT_TYPES = ['plan', 'code', 'review'] as const;
export const GATE_KINDS = ['plan_approval', 'code_review'] as const;
export const GATE_STATUSES = ['open', 'approved', 'rejected', 'changes_requested'] as const;
export const REVIEW_VERDICTS = ['approve', 'request_changes', 'comment'] as const;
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

export type Station = (typeof STATIONS)[number];
export type RunStatus = (typeof RUN_STATUSES)[number];
export type EndedRunStatus = (typeof ENDED_RUN_STATUSES)[number];
export type AgentType = (typeof AGENT_TYPES)[number];
export type GateKind = (typeof GATE_KINDS)[number];
export type GateStatus = (typeof GATE_STATUSES)[number];
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export type RiskLevel = (typeof RISK_LEVELS)[number];
export type TicketStatus = (typeof TICKET_STATUSES)[number];

// The stations an agent runs, and the agent type that runs each. Forge owns this mapping.
export const STATION_AGENT_TYPES = {
  plan: 'plan',
  build: 'code',
  review: 'review',
} as const satisfies Partial<Record<Station, AgentType>>;

export type AgentStation = keyof typeof STATION_AGENT_TYPES;

// The station whose latest succeeded output a run of this station starts from.
export const INPUT_STATIONS: Partial<Record<Station, AgentStation>> = {
  build: 'plan',
  review: 'build',
};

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
    // TODO: add `artifacts` once the Artifact shape is agreed
    auto_approve: z.boolean(),
    config_version: z.number().int().nullable(),
    created: z.iso.datetime(),
    modified: z.iso.datetime(),
  })
  .strict();

export type Ticket = z.infer<typeof ticketSchema>;

// NOTE: a ticket as the list returns it, without its station records
export const ticketSummarySchema = ticketSchema.omit({ stations: true });

export type TicketSummary = z.infer<typeof ticketSummarySchema>;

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

// What a run report changes: `output` is the agent's output document, `reason` why it did not succeed.
export interface RunReport {
  status: Exclude<RunStatus, 'requested'>;
  output?: Record<string, unknown>;
  reason?: string;
}

// The part of a review run's output forge reads: one verdict per pull request.
export const reviewOutputSchema = z
  .object({
    result: z
      .object({ reviews: z.array(z.object({ verdict: z.enum(REVIEW_VERDICTS) }).loose()) })
      .loose(),
  })
  .loose();

// The input of a plan run: what to do, built from the ticket.
export interface PlanRunInput {
  task: string;
}

// What a run starts from: a task, or the output document of the run it continues from.
export type RunInput = PlanRunInput | Record<string, unknown>;
