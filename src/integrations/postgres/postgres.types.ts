import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { pets } from './postgres.definitions';

export type Postgres = NodePgDatabase;
export type PetRow = typeof pets.$inferSelect;
