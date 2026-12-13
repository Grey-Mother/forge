import { artifacts, gates, pullRequests, stations, tickets } from './postgres.definitions';
import { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import { ticketArtifacts } from './postgres.definitions';
import { PgDatabase } from 'drizzle-orm/pg-core';

// NOTE: the client or a transaction, so a model can run inside one.
export type Postgres = PgDatabase<NodePgQueryResultHKT>;
export type TicketRow = typeof tickets.$inferSelect;
export type StationRow = typeof stations.$inferSelect;
export type GateRow = typeof gates.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
export type TicketArtifactRow = typeof ticketArtifacts.$inferSelect;
export type PullRequestRow = typeof pullRequests.$inferSelect;
export type NewPullRequestRow = typeof pullRequests.$inferInsert;
export type MigrateEnv = Readonly<{ DATABASE_URL: string; LOG_LEVEL: string }>;
