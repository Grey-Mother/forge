import { Database } from '../../helpers/constants';
import { DrizzleQueryError } from 'drizzle-orm';
import { DatabaseError } from 'pg';

// NOTE: Postgres refused a write because of a foreign key, read through Drizzle's wrapper
export function isForeignKeyViolation(err: unknown): boolean {
  const cause: unknown = err instanceof DrizzleQueryError ? err.cause : err;
  const isViolation: boolean =
    cause instanceof DatabaseError && cause.code === Database.FOREIGN_KEY_VIOLATION;

  return isViolation;
}
