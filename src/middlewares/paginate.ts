import { Common } from '../helpers/constants';
import { Context, Next } from 'koa';

const DEFAULT_PAGE: number = 1;
const DEFAULT_SORT: string = '-created';
const DESCENDING_PREFIX: string = '-';

export type SortOrder = 'asc' | 'desc';

export interface Pagination {
  page: number;
  limit: number;
  offset: number;
  sort: SortOrder;
  sortBy: string;
}

declare module 'koa' {
  interface DefaultState {
    pagination: Pagination;
  }
}

// NOTE: a HEAD request skips the swagger validation, so a value may be missing or not a number
function toPositive(value: unknown, fallback: number): number {
  const parsed: number = Number(value);

  return parsed > 0 ? parsed : fallback;
}

// NOTE: reads page, limit and sort from the query (validated by swagger) and fills the defaults.
// sort is a field name, with a leading "-" for the newest or highest first, as in "-created".
export async function paginate(ctx: Context, next: Next): Promise<void> {
  const { query } = ctx;

  const requestedLimit: number = toPositive(query.limit, Common.DEFAULT_PAGE_SIZE);
  const limit: number = Math.min(requestedLimit, Common.MAX_PAGE_SIZE);
  const page: number = toPositive(query.page, DEFAULT_PAGE);
  const offset: number = (page - 1) * limit;
  const field: string = typeof query.sort === 'string' ? query.sort : DEFAULT_SORT;
  const isDescending: boolean = field.startsWith(DESCENDING_PREFIX);
  const sortBy: string = isDescending ? field.slice(1) : field;
  const sort: SortOrder = isDescending ? 'desc' : 'asc';

  ctx.state.pagination = { page, limit, offset, sort, sortBy };

  await next();
}
