import { Database } from '../../helpers/constants';
import { DrizzleQueryError } from 'drizzle-orm';
import { DatabaseError } from 'pg';

// NOTE: Postgres refused a write because of a foreign key
export function isForeignKeyViolation(err: unknown): boolean {
  const isViolation: boolean = codeOf(err) === Database.FOREIGN_KEY_VIOLATION;

  return isViolation;
}

// NOTE: Postgres refused a write because of a unique constraint
export function isUniqueViolation(err: unknown): boolean {
  const isViolation: boolean = codeOf(err) === Database.UNIQUE_VIOLATION;

  return isViolation;
}

// NOTE: the Postgres error code, read through Drizzle's wrapper
function codeOf(err: unknown): string | undefined {
  const cause: unknown = err instanceof DrizzleQueryError ? err.cause : err;
  const code: string | undefined = cause instanceof DatabaseError ? cause.code : undefined;

  return code;
}
