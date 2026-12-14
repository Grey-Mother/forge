import { pullRequests, artifacts, stations, tickets, gates } from './postgres.definitions';
import { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import { ticketArtifacts } from './postgres.definitions';
import { PgDatabase } from 'drizzle-orm/pg-core';
import type { migrateEnv } from './migrate.env';

// NOTE: the client or a transaction, so a model can run inside one.
export type Postgres = PgDatabase<NodePgQueryResultHKT>;
export type TicketRow = typeof tickets.$inferSelect;
export type StationRow = typeof stations.$inferSelect;
export type GateRow = typeof gates.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
export type TicketArtifactRow = typeof ticketArtifacts.$inferSelect;
export type PullRequestRow = typeof pullRequests.$inferSelect;
export type NewPullRequestRow = typeof pullRequests.$inferInsert;
// NOTE: inferred, so it keeps LOG_LEVEL's union of pino's levels
export type MigrateEnv = typeof migrateEnv;
