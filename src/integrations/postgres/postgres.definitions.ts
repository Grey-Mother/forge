import { integer, varchar, bigint, unique, index, jsonb, text, uuid } from 'drizzle-orm/pg-core';
import { FallbackReason, AiProvider } from '../../servers/ai-credentials/ai-credentials.types';
import { PullRequestKey, RunEventType, PlanAnchor } from '../../servers/tickets/tickets.types';
import { uniqueIndex, primaryKey, pgSequence, pgTable, boolean } from 'drizzle-orm/pg-core';
import { AiProblem, Payer } from '../../servers/ai-credentials/ai-credentials.types';
import { ArtifactImage } from '../../servers/artifacts/artifacts.types';
import { AuthType } from '../../servers/mcp-servers/mcp-servers.types';
import { ChecksStatus, FailedCheck } from '../github/github.types';
import { ReportStatus } from '../../servers/reports/reports.types';
import { Pipeline } from '../../servers/pipeline/pipeline.types';
import { TokenAccess } from '../../servers/tokens/tokens.types';
import { Effort } from '../../servers/models/models.types';
import { doublePrecision } from 'drizzle-orm/pg-core';
import { numeric, check } from 'drizzle-orm/pg-core';
import { Database } from '../../helpers/constants';
import { AnyPgColumn } from 'drizzle-orm/pg-core';
import { AdapterPayload } from 'oidc-provider';
import { sql } from 'drizzle-orm';

// NOTE: no foreign keys on project_id and pipeline_id until those tables exist
export const tickets = pgTable(
  'tickets',
  {
    id: uuid('id').primaryKey(),
    key: text('key').notNull().unique(),
    title: text('title').notNull(),
    description: text('description').notNull(),
    type: text('type').notNull(),
    status: text('status').notNull(),
    origin: text('origin').notNull(),
    risk_level: text('risk_level'),
    risk_reason: text('risk_reason'),
    // NOTE: a GitHub login in lower case; null only on a row an older pod wrote, which reads as GITHUB_ORG and is filled at the next start
    organization: text('organization'),
    repositories: text('repositories').array().notNull(),
    tags: text('tags').array().notNull(),
    priority: text('priority'),
    dod: text('dod').array().notNull(),
    project_id: uuid('project_id'),
    pipeline_id: uuid('pipeline_id').notNull(),
    user_id: text('user_id').notNull(),
    station: text('station').notNull(),
    auto_approve: boolean('auto_approve').notNull(),
    // NOTE: the resolved pipeline the ticket was created under, or started under when it left the backlog later
    pipeline: jsonb('pipeline').$type<Pipeline>().notNull(),
    // NOTE: its place in its board column, lowest first; an insert without one, from an older pod, lands on top
    rank: doublePrecision('rank')
      .notNull()
      .default(sql`-floor(extract(epoch from clock_timestamp()) * 1000)`),
    // NOTE: set when a budget gate is approved; no run starts once the spend reaches it or BUDGET_TICKET_CAP_USD, the higher
    cost_cap_usd: numeric('cost_cap_usd', { ...Database.COST_USD, mode: 'number' }),
    // NOTE: the build runs in a row that were asked to fix failed checks; 0 again once the ticket changes station
    checks_rounds: integer('checks_rounds').notNull().default(0),
    // NOTE: the epic the ticket is a task of; null again once the epic is deleted, while part_number stays
    parent_id: uuid('parent_id').references((): AnyPgColumn => tickets.id, {
      onDelete: 'set null',
    }),
    part_number: integer('part_number'),
    start_by_hand: boolean('start_by_hand').notNull().default(false),
    parts_paused: boolean('parts_paused').notNull().default(false),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  (table) => [
    // NOTE: the database refuses a negative cap, whatever writes it
    check('tickets_cost_cap_usd_check', sql`${table.cost_cap_usd} >= 0`),
    // NOTE: the list filters by it in lower case, so the database refuses any other, whatever writes it
    check(
      'tickets_organization_lower_check',
      sql`${table.organization} = lower(${table.organization})`,
    ),
    // NOTE: also the index of an epic's tasks, as it starts with parent_id; nulls never collide
    uniqueIndex('tickets_parent_id_part_number_idx').on(table.parent_id, table.part_number),
    // NOTE: says "is not null", as a null number makes the check null, which Postgres lets pass
    check(
      'tickets_part_number_check',
      sql`${table.parent_id} is null or (${table.part_number} is not null and ${table.part_number} >= 1)`,
    ),
  ],
);

// NOTE: a failed insert still uses its number, so ticket keys can have gaps
export const ticketsKeySeq = pgSequence('tickets_key_seq');

// NOTE: one row per run (an attempt of a station); it outlives its ticket, so the month's spend never drops
export const runs = pgTable(
  'runs',
  {
    id: uuid('id').primaryKey(),
    ticket_id: uuid('ticket_id').references(() => tickets.id, { onDelete: 'set null' }),
    ticket_key: text('ticket_key').notNull(),
    station: text('station').notNull(),
    attempt: integer('attempt').notNull(),
    status: text('status').notNull(),
    output: jsonb('output').$type<Record<string, unknown>>(),
    reason: text('reason'),
    job_name: text('job_name'),
    model: text('model'),
    input_tokens: bigint('input_tokens', { mode: 'number' }),
    output_tokens: bigint('output_tokens', { mode: 'number' }),
    reasoning_tokens: bigint('reasoning_tokens', { mode: 'number' }),
    cache_read_tokens: bigint('cache_read_tokens', { mode: 'number' }),
    cache_write_tokens: bigint('cache_write_tokens', { mode: 'number' }),
    cost_usd: numeric('cost_usd', { ...Database.COST_USD, mode: 'number' }),
    started: bigint('started', { mode: 'number' }),
    finished: bigint('finished', { mode: 'number' }),
    // NOTE: null for a run requested while AI plans were off
    paid_by: text('paid_by').$type<Payer>(),
    fallback_reason: text('fallback_reason').$type<FallbackReason>(),
    // NOTE: when the run's pod first got the token of the plan; null while none did
    token_given: bigint('token_given', { mode: 'number' }),
    // NOTE: whether the run ever sent an event; stays true after the sweep deleted them
    has_events: boolean('has_events').notNull().default(false),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  (table) => [
    // NOTE: also the index of a ticket's runs and their cost, as it starts with ticket_id
    unique().on(table.ticket_id, table.station, table.attempt),
    // NOTE: one open run per ticket; a prepared statement (.prepare) would not use this partial index
    uniqueIndex('runs_open_run_idx')
      .on(table.ticket_id)
      .where(sql`${table.status} in ('requested', 'running')`),
    // NOTE: the month's spend is summed by when runs finished
    index('runs_finished_idx').on(table.finished),
    // NOTE: the database refuses a negative cost or count, whatever writes it
    check('runs_cost_usd_check', sql`${table.cost_usd} >= 0`),
    check(
      'runs_tokens_check',
      sql`${table.input_tokens} >= 0 and ${table.output_tokens} >= 0 and ${table.reasoning_tokens} >= 0 and ${table.cache_read_tokens} >= 0 and ${table.cache_write_tokens} >= 0`,
    ),
  ],
);

// NOTE: what a run's agent did, line by line; the sweep deletes those older than RUN_EVENTS_TTL_DAYS
export const runEvents = pgTable(
  'run_events',
  {
    run_id: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    type: text('type').$type<RunEventType>().notNull(),
    text: text('text').notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.run_id, table.seq] }),
    index('run_events_created_idx').on(table.created),
  ],
);

// NOTE: decided_by, decided and comment stay null until the gate is decided
export const gates = pgTable(
  'gates',
  {
    id: uuid('id').primaryKey(),
    ticket_id: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    status: text('status').notNull(),
    decided_by: text('decided_by'),
    decided: bigint('decided', { mode: 'number' }),
    comment: text('comment'),
    // NOTE: what an approved code_review was for; null on an approval from before the column, which was for all
    pull_requests: jsonb('pull_requests').$type<PullRequestKey[]>(),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  // NOTE: listGates' lookup, and at most one open gate per ticket and kind
  (table) => [
    index('gates_ticket_kind_status_created_idx').on(
      table.ticket_id,
      table.kind,
      table.status,
      table.created,
    ),
    uniqueIndex('gates_open_idx')
      .on(table.ticket_id, table.kind)
      .where(sql`${table.status} = 'open'`),
  ],
);

// NOTE: repository is stored lower-case in the column `repo`, since GitHub names are case-insensitive
export const pullRequests = pgTable(
  'pull_requests',
  {
    id: uuid('id').primaryKey(),
    ticket_id: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    run_id: uuid('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    repository: text('repo').notNull(),
    number: integer('number').notNull(),
    url: text('url').notNull(),
    merged: bigint('merged', { mode: 'number' }),
    merge_error: text('merge_error'),
    // NOTE: null until a build run reports it after GM-054, and while a new build run replaces what was pending
    checks_status: text('checks_status').$type<ChecksStatus>(),
    failed_checks: jsonb('failed_checks').$type<FailedCheck[]>(),
    // NOTE: the commit approved on GitHub, the only one forge then merges; null when a person decided in forge
    approved_sha: text('approved_sha'),
    // NOTE: the base branch it conflicts with, as forge last read it at a gate; null once a build reports it again
    conflicts_with: text('conflicts_with'),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  // NOTE: both for listPullRequests (every merge, hook and close) and cascade deletes
  (table) => [
    unique().on(table.repository, table.number),
    index('pull_requests_run_id_idx').on(table.run_id),
    index('pull_requests_ticket_id_idx').on(table.ticket_id),
  ],
);

// NOTE: one row per webhook delivery forge applied, so a redelivery changes nothing
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey(),
    provider: text('provider').notNull(),
    delivery_id: text('delivery_id').notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
  },
  (table) => [unique().on(table.provider, table.delivery_id)],
);

export const artifacts = pgTable('artifacts', {
  id: uuid('id').primaryKey(),
  type: text('type').notNull(),
  name: varchar('name', { length: 300 }).notNull(),
  content: text('content').notNull(),
  user_id: text('user_id').notNull(),
  // NOTE: what an image shows; null for every other type
  image: jsonb('image').$type<ArtifactImage>(),
  created: bigint('created', { mode: 'number' }).notNull(),
  modified: bigint('modified', { mode: 'number' }).notNull(),
});

// NOTE: every column of an artifact but its content, which can be large, for what lists artifacts
export const artifactSummaryColumns = {
  id: artifacts.id,
  type: artifacts.type,
  name: artifacts.name,
  image: artifacts.image,
  user_id: artifacts.user_id,
  created: artifacts.created,
  modified: artifacts.modified,
};

// NOTE: artifact_id has no cascade on purpose, so Postgres refuses to delete an attached artifact
export const ticketArtifacts = pgTable(
  'ticket_artifacts',
  {
    ticket_id: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    artifact_id: uuid('artifact_id')
      .notNull()
      .references(() => artifacts.id),
    user_id: text('user_id').notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ticket_id, table.artifact_id] }),
    index('ticket_artifacts_artifact_id_idx').on(table.artifact_id),
  ],
);

// NOTE: a comment on lines of a ticket's plan; plan_version is the artifact's `modified` then, as a plan can be edited in place
export const planComments = pgTable(
  'plan_comments',
  {
    id: uuid('id').primaryKey(),
    ticket_id: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    artifact_id: uuid('artifact_id')
      .notNull()
      .references(() => artifacts.id, { onDelete: 'cascade' }),
    plan_version: bigint('plan_version', { mode: 'number' }).notNull(),
    start_line: integer('start_line').notNull(),
    end_line: integer('end_line').notNull(),
    quote: text('quote').notNull(),
    // NOTE: the heading its first line is under, kept as an edit in place overwrites the plan it was on
    section: text('section'),
    body: text('body').notNull(),
    // NOTE: where forge-ui puts the picked words in the plan it draws; forge only keeps it
    anchor: jsonb('anchor').$type<PlanAnchor>(),
    user_id: text('user_id').notNull(),
    // NOTE: when it was sent to the agents, and the changes_requested decision it went with
    sent: bigint('sent', { mode: 'number' }),
    sent_gate_id: uuid('sent_gate_id').references(() => gates.id, { onDelete: 'cascade' }),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('plan_comments_ticket_created_idx').on(table.ticket_id, table.created),
    index('plan_comments_unsent_idx')
      .on(table.ticket_id)
      .where(sql`${table.sent} is null`),
    // NOTE: both for the cascade deletes
    index('plan_comments_artifact_id_idx').on(table.artifact_id),
    index('plan_comments_sent_gate_id_idx').on(table.sent_gate_id),
    // NOTE: the database refuses lines the wrong way round and a half-sent comment, whatever writes them
    check(
      'plan_comments_lines_check',
      sql`${table.start_line} >= 1 and ${table.end_line} >= ${table.start_line}`,
    ),
    check(
      'plan_comments_sent_check',
      sql`(${table.sent} is null) = (${table.sent_gate_id} is null)`,
    ),
  ],
);

// NOTE: ticket_id waits for waits_for_id; user_id is who set the link
export const ticketWaits = pgTable(
  'ticket_waits',
  {
    ticket_id: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    waits_for_id: uuid('waits_for_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    user_id: text('user_id').notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.ticket_id, table.waits_for_id] }),
    index('ticket_waits_waits_for_id_idx').on(table.waits_for_id),
    // NOTE: the database refuses a ticket that waits for itself, whatever writes it
    check('ticket_waits_self_check', sql`${table.ticket_id} <> ${table.waits_for_id}`),
  ],
);

// NOTE: an invite is a row with status invited; subject is the provider's id, set at the first sign-in
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    // NOTE: lower case, so one person is one row
    email: text('email').notNull().unique(),
    // NOTE: the provider's, written again at every sign-in; nickname is the person's own
    name: text('name'),
    nickname: text('nickname'),
    role: text('role').notNull(),
    status: text('status').notNull(),
    subject: text('subject'),
    // NOTE: the inviting admin's email; null for an admin of ADMIN_EMAILS
    invited_by: text('invited_by'),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  // NOTE: sign-in looks the email up in lower case, so the database refuses any other, whatever writes it
  (table) => [check('users_email_lower_check', sql`${table.email} = lower(${table.email})`)],
);

// NOTE: id is the sha256 of the cookie's token, so a leaked table signs nobody in
export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    expires: bigint('expires', { mode: 'number' }).notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
  },
  (table) => [
    index('sessions_user_id_idx').on(table.user_id),
    index('sessions_expires_idx').on(table.expires),
  ],
);

// NOTE: hash is the sha256 of the token, as in sessions; the token itself is shown once and never stored
export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid('id').primaryKey(),
    hash: text('hash').notNull().unique(),
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    access: text('access').$type<TokenAccess>().notNull(),
    expires: bigint('expires', { mode: 'number' }).notNull(),
    last_used: bigint('last_used', { mode: 'number' }),
    created: bigint('created', { mode: 'number' }).notNull(),
  },
  (table) => [index('api_tokens_user_id_idx').on(table.user_id)],
);

// NOTE: what oidc-provider keeps of a sign-in to /mcp; a Grant is a connected app, and hash the sha256 of a code or token
export const oauthRecords = pgTable(
  'oauth_records',
  {
    kind: text('kind').notNull(),
    hash: text('hash').notNull(),
    connection_id: uuid('connection_id'),
    user_id: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    // NOTE: the app's own name for itself, on a connection only
    name: text('name'),
    data: jsonb('data').$type<AdapterPayload>().notNull(),
    consumed: bigint('consumed', { mode: 'number' }),
    last_used: bigint('last_used', { mode: 'number' }),
    expires: bigint('expires', { mode: 'number' }).notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.kind, table.hash] }),
    index('oauth_records_connection_id_kind_idx').on(table.connection_id, table.kind),
    index('oauth_records_user_id_idx').on(table.user_id),
    index('oauth_records_expires_idx').on(table.expires),
  ],
);

// NOTE: what an admin saved for an agent of the pipeline; a row has a model, an effort or both
export const modelSettings = pgTable('model_settings', {
  agent: text('agent').primaryKey(),
  model: text('model'),
  effort: text('effort').$type<Effort>(),
  modified: bigint('modified', { mode: 'number' }).notNull(),
  // NOTE: the admin's email, as decided_by
  modified_by: text('modified_by').notNull(),
});

// NOTE: secret is the token of a person's AI plan, encrypted; problem is why a run last could not use it
export const aiCredentials = pgTable(
  'ai_credentials',
  {
    user_id: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text('provider').$type<AiProvider>().notNull(),
    secret: text('secret').notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
    problem: text('problem').$type<AiProblem>(),
    last_failed: bigint('last_failed', { mode: 'number' }),
  },
  (table) => [primaryKey({ columns: [table.user_id, table.provider] })],
);

// NOTE: a remote MCP server the agents may use; secret is its token, encrypted for this id
export const mcpServers = pgTable(
  'mcp_servers',
  {
    id: uuid('id').primaryKey(),
    name: text('name').notNull().unique(),
    url: text('url').notNull(),
    auth_type: text('auth_type').$type<AuthType>().notNull(),
    // NOTE: the header its token goes in; null for bearer, which uses Authorization
    auth_header: text('auth_header'),
    secret: text('secret').notNull(),
    enabled: boolean('enabled').notNull(),
    all_organizations: boolean('all_organizations').notNull(),
    // NOTE: GitHub logins in lower case, kept but not used while all_organizations is true
    organizations: text('organizations').array().notNull(),
    stations: text('stations').array().notNull(),
    token_saved: bigint('token_saved', { mode: 'number' }).notNull(),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  // NOTE: a row that breaks one of these would reach no run, or fail in one, without a word
  (table) => [
    check(
      'mcp_servers_stations_check',
      sql`cardinality(${table.stations}) > 0 and ${table.stations} <@ array['plan', 'build', 'review']::text[]`,
    ),
    check(
      'mcp_servers_organizations_lower_check',
      sql`${table.organizations}::text = lower(${table.organizations}::text)`,
    ),
    check(
      'mcp_servers_auth_header_check',
      sql`(${table.auth_type} = 'header') = (${table.auth_header} is not null)`,
    ),
  ],
);

// NOTE: one row per day a daily report was due, so restarts and several pods post it once
export const dailyReports = pgTable('daily_reports', {
  // NOTE: the date in DAILY_REPORT_TIME_ZONE, as YYYY-MM-DD
  day: text('day').primaryKey(),
  status: text('status').$type<ReportStatus>().notNull(),
  // NOTE: the report has what happened after covered_from, up to and with covered_until
  covered_from: bigint('covered_from', { mode: 'number' }).notNull(),
  covered_until: bigint('covered_until', { mode: 'number' }).notNull(),
  // NOTE: when a pod last started to post it; null on a day with nothing to report
  claimed: bigint('claimed', { mode: 'number' }),
  // NOTE: why Slack does not have it, or may not
  reason: text('reason'),
  created: bigint('created', { mode: 'number' }).notNull(),
  modified: bigint('modified', { mode: 'number' }).notNull(),
});
