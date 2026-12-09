import { paginate, Pagination } from '../../src/middlewares/paginate';
import { Common } from '../../src/helpers/constants';
import { Context } from 'koa';
import { vi } from 'vitest';

describe('paginate', function () {
  const next = vi.fn();

  async function run(query: Record<string, unknown>): Promise<Pagination> {
    const ctx = { query, state: {} } as unknown as Context;

    await paginate(ctx, next);

    return ctx.state.pagination;
  }

  beforeEach(function () {
    vi.resetAllMocks();
  });

  it('should default to the first page, the default page size and newest first', async function () {
    const expected: Pagination = {
      page: 1,
      limit: Common.DEFAULT_PAGE_SIZE,
      offset: 0,
      sort: 'desc',
      sortBy: 'created',
    };

    expect(await run({})).toEqual(expected);

    expect(next).toHaveBeenCalledOnce();
  });

  it.each([
    ['strings', { page: '3', limit: '10' }],
    ['numbers', { page: 3, limit: 10 }],
  ])(
    'should read page and limit sent as %s and work out the offset',
    async function (_label, query) {
      expect(await run(query)).toMatchObject({ page: 3, limit: 10, offset: 20 });
    },
  );

  it.each([
    ['-created', 'desc', 'created'],
    ['created', 'asc', 'created'],
    ['-modified', 'desc', 'modified'],
    ['modified', 'asc', 'modified'],
  ])('should read sort=%s as %s by %s', async function (sort, order, sortBy) {
    expect(await run({ sort })).toMatchObject({ sort: order, sortBy });
  });

  it('should never ask for more than the maximum page size', async function () {
    const limit: number = Common.MAX_PAGE_SIZE + 1;

    expect(await run({ limit })).toMatchObject({ limit: Common.MAX_PAGE_SIZE });
  });

  it.each([
    ['not a number', 'abc'],
    ['repeated', ['10', '20']],
    ['negative', '-5'],
    ['zero', '0'],
    ['a fraction', '1.5'],
  ])('should fall back to the defaults when page and limit are %s', async function (_label, value) {
    const expected: Partial<Pagination> = { page: 1, limit: Common.DEFAULT_PAGE_SIZE, offset: 0 };

    expect(await run({ page: value, limit: value })).toMatchObject(expected);
  });
});
