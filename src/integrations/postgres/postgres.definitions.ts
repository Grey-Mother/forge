import {
  pgSequence,
  pgTable,
  boolean,
  integer,
  bigint,
  varchar,
  unique,
  text,
  uuid,
} from 'drizzle-orm/pg-core';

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

// One row per attempt of a station on a ticket. Repository, model and cost belong to its runs.
// NOTE: a run starts at `created` and ends at `modified` once its status is terminal, so nothing may
// update a finished row. Add an `ended` column if that stops holding.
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
    created: bigint('created', { mode: 'number' }).notNull(),
    modified: bigint('modified', { mode: 'number' }).notNull(),
  },
  (table) => [unique().on(table.ticket_id, table.name, table.attempt)],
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
