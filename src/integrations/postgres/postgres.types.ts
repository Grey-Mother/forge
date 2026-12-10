import { artifacts, stations, tickets } from './postgres.definitions';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';

export type Postgres = NodePgDatabase;
export type TicketRow = typeof tickets.$inferSelect;
export type StationRow = typeof stations.$inferSelect;
export type ArtifactRow = typeof artifacts.$inferSelect;
