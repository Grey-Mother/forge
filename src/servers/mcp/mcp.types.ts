import { RUN_STATUSES, TICKET_TYPES, GATE_KINDS, STATIONS } from '../tickets/tickets.types';
import { TICKET_PRIORITIES, TICKET_STATUSES, RISK_LEVELS } from '../tickets/tickets.types';
import { ticketSummarySchema, GATE_STATUSES, Ticket } from '../tickets/tickets.types';
import { TEXT_ARTIFACT_TYPES, ARTIFACT_TYPES } from '../artifacts/artifacts.types';
import { PipelineGate, PipelineRisk } from '../pipeline/pipeline.types';
import { pullRequestKeySchema } from '../tickets/tickets.types';
import { ImageContent } from '../artifacts/artifacts.types';
import { RequestContext } from '../../middlewares/context';
import { RunResource } from '../tickets/tickets.types';
import { Common, Mcp } from '../../helpers/constants';
import { GateKind } from '../tickets/tickets.types';
import { Budget } from '../budget/budget.types';
import { z } from 'zod';

// NOTE: these describe the inputs to the model; the API behind each tool is what validates them
const ticket = z.string().describe('The ticket: its key, such as GM-123, or its ID');

const risk = z
  .object({ level: z.enum(RISK_LEVELS).exclude(['R0']), reason: z.string().optional() })
  .describe(
    'How risky the change is, R1 lowest to R3 highest. Lowering it needs a reason. R0, which has no gates, is set in the UI.',
  );

const organization = z
  .string()
  .optional()
  .describe(
    'The GitHub organization the ticket belongs to: a login from list_organizations. Left out, the ticket gets the default one for good: it cannot be changed later. When there are several and the user did not say which, ask.',
  );

const fields = {
  title: z.string().describe('Up to 300 characters'),
  description: z.string().describe('Markdown: what to change and why'),
  dod: z
    .array(z.string())
    .min(1)
    .describe('Definition of done: one item per entry, each checkable as pass or fail'),
  type: z.enum(TICKET_TYPES).optional(),
  priority: z.enum(TICKET_PRIORITIES).optional(),
  risk: risk.optional(),
  repositories: z
    .array(z.string())
    .optional()
    .describe('owner/name on GitHub. May be left out: the plan names them.'),
  tags: z.array(z.string()).optional(),
  waits_for: z
    .array(z.string())
    .optional()
    .describe(
      'The tickets this one waits for: keys such as GM-123, or IDs, up to 20. It replaces the whole list, and [] clears it. Only while the ticket is in the backlog, and only those the user named.',
    ),
};

export const listTicketsInput = z.object({
  status: z
    .enum(TICKET_STATUSES)
    .optional()
    .describe('ready is the backlog; waiting means a person must decide its gate'),
  station: z.enum(STATIONS).optional(),
  risk: z.enum(RISK_LEVELS).optional(),
  tag: z.string().optional(),
  user_id: z.string().optional().describe('The email of who created the ticket'),
  organization: z
    .string()
    .optional()
    .describe('Only tickets of this GitHub organization: a login from list_organizations'),
  sort: z.enum(['-created', 'created', '-modified', 'modified', 'rank']).optional(),
  page: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(Common.MAX_PAGE_SIZE).default(Mcp.LIST_LIMIT),
});

export const noInput = z.object({});

export const ticketInput = z.object({ ticket });

export const startTicketInput = z.object({
  ticket,
  start_anyway: z
    .boolean()
    .optional()
    .describe(
      'Start it although a ticket it waits for is not done. Only when the user said so for this ticket.',
    ),
});

export const runInput = z.object({
  ticket,
  run_id: z.uuid().describe("The ID of one of the ticket's `runs`, from get_ticket"),
});

export const artifactInput = z.object({
  artifact_id: z.uuid().describe("The ID of one of the ticket's `artifacts`, from get_ticket"),
});

// NOTE: only a new ticket takes an organization: it never changes afterwards
export const createTicketInput = z.object({ ...fields, organization });

export const updateTicketInput = z.object(fields).partial().extend({ ticket });

export const addArtifactInput = z.object({
  ticket,
  // NOTE: no image, as a model cannot write one out in base64
  type: z.enum(TEXT_ARTIFACT_TYPES),
  name: z.string().describe('Up to 300 characters'),
  content: z.string().describe("Markdown, up to 1 MB. A link's content is its URL."),
});

export const listArtifactsInput = z.object({
  type: z.enum(ARTIFACT_TYPES).optional(),
  user_id: z.string().optional().describe('The email of who created it'),
  sort: z.enum(['-created', 'created', '-modified', 'modified']).optional(),
  page: z.number().int().min(1).optional(),
  limit: z.number().int().min(1).max(Common.MAX_PAGE_SIZE).default(Mcp.LIST_LIMIT),
});

// NOTE: the kind and the ticket are what the person reads when asked to allow the call; the ID alone says nothing
export const decideGateInput = z.strictObject({
  ticket,
  gate: z.enum(GATE_KINDS).describe('Which gate it is, as show_ticket names it'),
  gate_id: z.uuid().describe('The ID of the open gate, from show_ticket'),
  decision: z.enum(GATE_STATUSES).exclude(['open']),
  comment: z
    .string()
    .optional()
    .describe('Why. With changes_requested, what the agents should change: they read it.'),
  pull_requests: z
    .array(pullRequestKeySchema)
    .optional()
    .describe(
      'Only with approved at code_review: the pull requests to merge, each by its `repository` and `number` from get_ticket. The ticket keeps waiting for the rest. Leave it out to merge all.',
    ),
});

export type GateDecisionInput = z.infer<typeof decideGateInput>;

export const statusInput = z.object({
  ticket: z.string().optional().describe('A ticket such as GM-123; the whole board without one'),
});

// NOTE: what the drawings read of a run, of the pipeline, of a page of tickets and of the budget
export const shownRunSchema = z.object({
  station: z.enum(STATIONS),
  status: z.enum(RUN_STATUSES),
  started: z.string().optional(),
  finished: z.string().optional(),
  error: z.string().optional(),
}) satisfies z.ZodType<Pick<RunResource, 'station' | 'status' | 'started' | 'finished' | 'error'>>;

export const shownPipelineSchema = z.object({
  gates: z.array(
    z.object({ name: z.string(), title: z.string() }) satisfies z.ZodType<
      Pick<PipelineGate, 'name' | 'title'>
    >,
  ),
  risks: z.record(
    z.enum(RISK_LEVELS),
    z.object({ gates: z.array(z.string()) }) satisfies z.ZodType<PipelineRisk>,
  ),
});

export const shownPageSchema = z.object({
  metadata: z.object({ total: z.number() }),
  data: z.array(ticketSummarySchema),
});

export const shownBudgetSchema = z.object({
  month: z.string(),
  spent_usd: z.number(),
  monthly_usd: z.number().optional(),
}) satisfies z.ZodType<Pick<Budget, 'month' | 'spent_usd' | 'monthly_usd'>>;

export type ShownRun = z.infer<typeof shownRunSchema>;
export type ShownPage = z.infer<typeof shownPageSchema>;

// NOTE: runs has the latest of each station. The pipeline is today's: the ticket's own copy is not in the API,
// so a gate that was added to or taken from its risk since is drawn as it is now
export interface TicketView {
  ticket: Ticket;
  runs: ShownRun[];
  pipeline: z.infer<typeof shownPipelineSchema>;
  url?: string;
  now: number;
}

export interface BoardView {
  waiting: ShownPage;
  working: ShownPage;
  backlog: ShownPage;
  done: ShownPage;
  failed: ShownPage;
  budget: z.infer<typeof shownBudgetSchema>;
  now: number;
}

// NOTE: what is drawn, twice from the same data: as Markdown for the reply, and by views/card.html in clients that show cards
export type State = 'passed' | 'working' | 'gate' | 'stuck' | 'ended' | 'ahead';

// NOTE: the address of a pull request is apart from the text, which is escaped
export interface Detail {
  url?: string;
  text: string;
}

export interface TicketCard {
  key: string;
  title: string;
  facts: string[];
  steps: { state: State; label: string; notes: string[]; details: Detail[] }[];
  gate?: GateKind;
  next: string;
  url?: string;
}

export interface BoardRow {
  key: string;
  title: string;
  at: string;
  risk: string;
  age: string;
}

export interface BoardCard {
  facts: string[];
  groups: { title: string; state: State; rows: BoardRow[] }[];
}

// NOTE: an artifact as get_artifact answers it; an image is apart, and artifact is then without its content
export interface ReadArtifact {
  artifact: object;
  image?: ImageContent;
}

// NOTE: who calls a tool, as the requests to forge's API carry it
export interface Caller {
  url: string;
  headers: Record<string, string>;
  // NOTE: for the logs
  context: RequestContext;
}
