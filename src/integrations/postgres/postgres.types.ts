import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { tickets } from './postgres.definitions';

export type Postgres = NodePgDatabase;
export type TicketRow = typeof tickets.$inferSelect;
