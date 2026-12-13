import {
  uniqueIndex,
  primaryKey,
  pgSequence,
  pgTable,
  boolean,
  integer,
  varchar,
  bigint,
  unique,
  index,
  jsonb,
  text,
  uuid,
} from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// NOTE: project_id, pipeline_id and config_version carry no foreign keys until those tables exist.
// Enum-like columns are text; the allowed values are enforced by the OpenAPI contract.
export const tickets = pgTable('tickets', {
  id: uuid('id').primaryKey(),
  key: text('key').notNull().unique(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  type: text('type').notNull(),
  status: text('status').notNull(),
  origin: text('origin').notNull(),
  risk_level: text('risk_level'),
  risk_reason: text('risk_reason'),
  repositories: text('repositories').array().notNull(),
  tags: text('tags').array().notNull(),
  priority: text('priority'),
  dod: text('dod').array().notNull(),
  project_id: uuid('project_id'),
  pipeline_id: uuid('pipeline_id').notNull(),
  user_id: text('user_id').notNull(),
  station: text('station').notNull(),
  auto_approve: boolean('auto_approve').notNull(),
  config_version: integer('config_version'),
  created: bigint('created', { mode: 'number' }).notNull(),
  modified: bigint('modified', { mode: 'number' }).notNull(),
});

// The number in a ticket key. A failed insert still uses its number, so keys can have gaps.
export const ticketsKeySeq = pgSequence('tickets_key_seq');

// One row per run: an attempt of a station on a ticket, and its id is the run_id. One agent pod covers
// all the ticket's repositories. `output` is the agent's output document and `reason` why the run did
// not succeed. Status moves requested -> running -> succeeded | incomplete | failed.
// NOTE: a run starts at `created` and ends at `modified` once its status is terminal, so nothing may
// update a finished row; that is also what makes a repeated report a no-op. Add an `ended` column if
// that stops holding.
export const stations = pgTable(
  'stations',
  {
    id: uuid('id').primaryKey(),
    ticket_id: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    status: text('status').notNull(),
    attempt: integer('attempt').notNull(),
    output: jsonb('output').$type<Record<string, unknown>>(),
    reason: text('reason'),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  (table) => [
    unique().on(table.ticket_id, table.name, table.attempt),
    // NOTE: one open run per ticket; also the sweep's lookup of open runs. The planner uses a partial
    // index only with a custom plan, so a named prepared statement (.prepare) would not use it.
    uniqueIndex('stations_open_run_idx')
      .on(table.ticket_id)
      .where(sql`${table.status} in ('requested', 'running')`),
  ],
);

// A human decision point on a ticket: kind plan_approval | code_review, status open | approved |
// rejected | changes_requested. decided_by, decided and comment are set once it is decided.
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
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  // NOTE: getLatestGate's lookup, and at most one open gate per ticket and kind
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

// A pull request a code run opened, one per repository. repo is stored lower-case, since GitHub names
// are case-insensitive. A pull request a later run reports again moves to that run.
export const pullRequests = pgTable(
  'pull_requests',
  {
    id: uuid('id').primaryKey(),
    ticket_id: uuid('ticket_id')
      .notNull()
      .references(() => tickets.id, { onDelete: 'cascade' }),
    run_id: uuid('run_id')
      .notNull()
      .references(() => stations.id, { onDelete: 'cascade' }),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    url: text('url').notNull(),
    merged: bigint('merged', { mode: 'number' }),
    merge_error: text('merge_error'),
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  // NOTE: run_id for listPullRequests (every merge, hook and close), ticket_id for cascade deletes
  (table) => [
    unique().on(table.repo, table.number),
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

// NOTE: url is at most 512 characters, so the plain unique constraint fits a btree index entry
export const artifacts = pgTable('artifacts', {
  id: uuid('id').primaryKey(),
  type: text('type').notNull(),
  name: varchar('name', { length: 300 }).notNull(),
  url: varchar('url', { length: 512 }).notNull().unique(),
  user_id: text('user_id').notNull(),
  created: bigint('created', { mode: 'number' }).notNull(),
  modified: bigint('modified', { mode: 'number' }).notNull(),
});

// One row per link between a ticket and an artifact; `created` is when it was attached and orders a
// ticket's artifacts. `user_id` is the user who attached it.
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
