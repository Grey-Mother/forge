import { databaseErrorCode } from '../../helpers/errors';
import { Database } from '../../helpers/constants';

// NOTE: Postgres refused a write because of a foreign key
export function isForeignKeyViolation(err: unknown): boolean {
  const isViolation: boolean = databaseErrorCode(err) === Database.FOREIGN_KEY_VIOLATION;

  return isViolation;
}

// NOTE: Postgres refused a write because of a unique constraint
export function isUniqueViolation(err: unknown): boolean {
  const isViolation: boolean = databaseErrorCode(err) === Database.UNIQUE_VIOLATION;

  return isViolation;
}
