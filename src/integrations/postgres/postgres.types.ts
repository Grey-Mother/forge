import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { stations, tickets } from './postgres.definitions';

export type Postgres = NodePgDatabase;
export type TicketRow = typeof tickets.$inferSelect;
export type StationRow = typeof stations.$inferSelect;
