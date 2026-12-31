import { modelSettings, oauthRecords, ticketWaits, runEvents } from './postgres.definitions';
import { ticketArtifacts, aiCredentials, apiTokens, users } from './postgres.definitions';
import { pullRequests, artifacts, tickets, gates, runs } from './postgres.definitions';
import { dailyReports, planComments, mcpServers } from './postgres.definitions';
import { NodePgQueryResultHKT } from 'drizzle-orm/node-postgres';
import { PgDatabase } from 'drizzle-orm/pg-core';
import type { migrateEnv } from './migrate.env';
import type { SQL } from 'drizzle-orm';

// NOTE: the client or a transaction, so a model can run inside one
export type Postgres = PgDatabase<NodePgQueryResultHKT>;
export type TicketRow = typeof tickets.$inferSelect;
// NOTE: key is SQL: the insert takes its number from the sequence
export type NewTicketRow = Omit<typeof tickets.$inferInsert, 'key'> & { key: SQL };
export type RunRow = typeof runs.$inferSelect;
export type RunEventRow = typeof runEvents.$inferSelect;
export type GateRow = typeof gates.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
export type TicketArtifactRow = typeof ticketArtifacts.$inferSelect;
export type TicketWaitRow = typeof ticketWaits.$inferSelect;
export type PullRequestRow = typeof pullRequests.$inferSelect;
export type PlanCommentRow = typeof planComments.$inferSelect;
export type UserRow = typeof users.$inferSelect;
export type TokenRow = typeof apiTokens.$inferSelect;
export type OauthRow = typeof oauthRecords.$inferSelect;
export type ModelSettingsRow = typeof modelSettings.$inferSelect;
export type AiCredentialRow = typeof aiCredentials.$inferSelect;
export type McpServerRow = typeof mcpServers.$inferSelect;
export type DailyReportRow = typeof dailyReports.$inferSelect;
export type NewPullRequestRow = typeof pullRequests.$inferInsert;
// NOTE: inferred, so it keeps LOG_LEVEL's union of pino's levels
export type MigrateEnv = typeof migrateEnv;
