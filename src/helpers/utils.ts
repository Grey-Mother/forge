import { ROLE_PERMISSIONS, Permission, Actor } from '../servers/users/users.types';
import { artifactSchema, Artifact } from '../servers/artifacts/artifacts.types';
import { ArtifactRow } from '../integrations/postgres/postgres.types';
import { Http2ServerResponse, Http2ServerRequest } from 'http2';
import { IncomingMessage, ServerResponse } from 'http';
import HttpStatusCodes from 'http-status-codes';
import { Common } from './constants';

export function exit(code: number): void {
  process.exitCode = code;
  process.exit();
}

export type Callback = (
  req: IncomingMessage | Http2ServerRequest,
  res: ServerResponse | Http2ServerResponse,
) => Promise<void>;

// NOTE: Postgres text and jsonb cannot hold U+0000, so it is dropped before a value is stored
export function stripNul(text: string): string {
  const stripped: string = text.replaceAll(Common.NUL, Common.EMPTY_STRING);

  return stripped;
}

// NOTE: drops U+0000 from every string of a JSON document, keys included
export function stripNulFromDocument(document: Record<string, unknown>): Record<string, unknown> {
  const entries: [string, unknown][] = Object.entries(document).map(([key, value]) => [
    stripNul(key),
    stripNulDeep(value),
  ]);

  const stripped: Record<string, unknown> = Object.fromEntries(entries);

  return stripped;
}

function stripNulDeep(value: unknown): unknown {
  if (isString(value)) {
    const stripped: string = stripNul(value);

    return stripped;
  }

  if (Array.isArray(value)) {
    const stripped: unknown[] = value.map(stripNulDeep);

    return stripped;
  }

  if (isDocument(value)) {
    const stripped: Record<string, unknown> = stripNulFromDocument(value);

    return stripped;
  }

  return value;
}

// NOTE: a JSON object: not null and not a list
export function isDocument(value: unknown): value is Record<string, unknown> {
  const isRecord: boolean = isObject(value) && !Array.isArray(value);

  return isRecord;
}

// NOTE: typeof null is 'object', so null is checked apart
export function isObject(value: unknown): value is object {
  const isNonNull: boolean = typeof value === 'object' && value !== null;

  return isNonNull;
}

export function isString(value: unknown): value is string {
  const isText: boolean = typeof value === 'string';

  return isText;
}

export function isNumber(value: unknown): value is number {
  const isNumeric: boolean = typeof value === 'number';

  return isNumeric;
}

export function isServerError(status: number): boolean {
  const isServer: boolean = status >= HttpStatusCodes.INTERNAL_SERVER_ERROR;

  return isServer;
}

// NOTE: ctx.get returns '' for a header the caller did not send
export function isSent(header: string): boolean {
  const isPresent: boolean = header !== Common.EMPTY_STRING;

  return isPresent;
}

export function isHttps(protocol: string): boolean {
  const isSecure: boolean = protocol === Common.HTTPS_PROTOCOL;

  return isSecure;
}

// NOTE: whether the role of the person who makes a request has the permission
export function can({ role }: Actor, permission: Permission): boolean {
  const isAllowed: boolean = ROLE_PERMISSIONS[role].includes(permission);

  return isAllowed;
}

export function isEmpty(items: readonly unknown[]): boolean {
  const empty: boolean = items.length === 0;

  return empty;
}

// NOTE: a saved row as the API returns it: its times as ISO date-times
export function toArtifact(row: ArtifactRow): Artifact {
  const { created, modified, ...rest }: ArtifactRow = row;

  const artifact: Artifact = artifactSchema.parse({
    ...rest,
    created: new Date(created).toISOString(),
    modified: new Date(modified).toISOString(),
  });

  return artifact;
}
