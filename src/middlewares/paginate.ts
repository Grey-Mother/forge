import { Common } from '../helpers/constants';
import { isString } from '../helpers/utils';
import { Context, Next } from 'koa';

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
  const positive: number = isPositiveInteger(parsed) ? parsed : fallback;

  return positive;
}

function isPositiveInteger(value: number): boolean {
  const isPositive: boolean = Number.isInteger(value) && value > 0;

  return isPositive;
}

// NOTE: reads page, limit and sort from the query; a leading "-" in sort means descending
export async function paginate(ctx: Context, next: Next): Promise<void> {
  const { query }: Context = ctx;
  const requestedLimit: number = toPositive(query.limit, Common.DEFAULT_PAGE_SIZE);
  const limit: number = Math.min(requestedLimit, Common.MAX_PAGE_SIZE);
  const page: number = toPositive(query.page, Common.DEFAULT_PAGE);
  const offset: number = (page - 1) * limit;
  const field: string = isString(query.sort) ? query.sort : Common.DEFAULT_SORT;
  const isDescending: boolean = field.startsWith(Common.DESCENDING_PREFIX);
  const sortBy: string = isDescending ? field.slice(Common.DESCENDING_PREFIX.length) : field;
  const sort: SortOrder = isDescending ? 'desc' : 'asc';

  ctx.state.pagination = { page, limit, offset, sort, sortBy };

  await next();
}
