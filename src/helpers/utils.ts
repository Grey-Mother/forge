import { Http2ServerResponse, Http2ServerRequest } from 'http2';
import { IncomingMessage, ServerResponse } from 'http';

export function exit(code: number): void {
  process.exitCode = code;
  process.exit();
}

export type Callback = (
  req: IncomingMessage | Http2ServerRequest,
  res: ServerResponse | Http2ServerResponse,
) => Promise<void>;

const NUL: string = '\u0000';

// NOTE: Postgres text and jsonb cannot hold U+0000, so it is dropped before a value is stored
export function stripNul(text: string): string {
  const stripped: string = text.replaceAll(NUL, '');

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
  if (typeof value === 'string') {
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
  const isObject: boolean = typeof value === 'object' && value !== null && !Array.isArray(value);

  return isObject;
}

export function isEmpty(items: readonly unknown[]): boolean {
  const empty: boolean = items.length === 0;

  return empty;
}
