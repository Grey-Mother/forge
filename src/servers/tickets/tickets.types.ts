import { z } from 'zod';

export const TICKET_TYPES = ['feature', 'bug', 'chore', 'triage'] as const;
export const TICKET_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export const RISK_LEVELS = ['R0', 'R1', 'R2', 'R3'] as const;
export const TICKET_ORIGINS = ['ui', 'api', 'mcp', 'monitoring', 'import'] as const;
export const STATIONS = ['intake', 'plan', 'build', 'review', 'deploy'] as const;
export const TICKET_SORTS = ['-created', 'created', '-modified', 'modified'] as const;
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

// NOTE: one record per attempt of a station on the ticket
export const stationRecordSchema = z
  .object({
    id: z.uuid(),
    name: z.enum(STATIONS),
    status: z.string(),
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

// NOTE: mirrors the listTickets query in swagger.yaml, which already validated it; parsing only narrows the type
export const listTicketsQuerySchema = z.object({
  status: z.enum(TICKET_STATUSES).optional(),
  station: z.enum(STATIONS).optional(),
  risk: z.enum(RISK_LEVELS).optional(),
  tag: z.string().optional(),
  user_id: z.string().optional(),
  project_id: z.string().optional(),
  sort: z.enum(TICKET_SORTS).optional(),
  page: z.coerce.number().optional(),
  limit: z.coerce.number().optional(),
});

export type ListTicketsQuery = z.infer<typeof listTicketsQuerySchema>;
export type TicketSort = (typeof TICKET_SORTS)[number];
export type TicketFilters = Omit<ListTicketsQuery, 'sort' | 'page' | 'limit'>;

export interface TicketPaging {
  sort: TicketSort;
  page: number;
  limit: number;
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
    ticket_key: z.string(),
    station: z.enum(STATIONS).exclude(['intake']),
    attempt: z.number().int().min(1),
    repositories: z.array(z.string()),
  })
  .strict();

export type StationRequested = z.infer<typeof stationRequestedSchema>;
