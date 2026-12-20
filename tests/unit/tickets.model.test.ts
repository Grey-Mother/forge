import { RunColumns, StationRecord, Run } from '../../src/servers/tickets/tickets.types';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Postgres } from '../../src/integrations/postgres';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Query, SQL } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { vi } from 'vitest';

// NOTE: env.ts hard-exits when a var is missing (no .env in CI)
vi.mock('../../src/helpers/env', () => ({ env: { TICKET_KEY_PREFIX: 'GM' } }));

describe('When the model maps a run to its station record', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);
  let row: RunColumns;

  function toRecord(columns: RunColumns): StationRecord {
    const record: StationRecord = model['toStationRecord'](columns);

    return record;
  }

  beforeEach(function () {
    const now: number = Date.now();

    row = {
      id: randomUUID(),
      name: 'build',
      status: 'succeeded',
      attempt: 1,
      job_name: null,
      model: null,
      input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      cost_usd: null,
      started: null,
      finished: null,
      created: now,
      modified: now,
    };
  });

  it.each([
    { name: 'a cost', cost_usd: 1.25, expected: { cost_usd: 1.25 } },
    { name: 'a cost of 0', cost_usd: 0, expected: { cost_usd: 0 } },
    { name: 'no cost', cost_usd: null, expected: {} },
  ])('should map a run with $name', function ({ cost_usd, expected }) {
    const { id, name, status, attempt }: RunColumns = row;
    const record: StationRecord = toRecord({ ...row, cost_usd });

    expect(record).toStrictEqual({
      id,
      name,
      status,
      attempt,
      ...expected,
    });
  });
});

describe('When the model maps a run with its runs row', function () {
  const NOW: number = 10_000_000;
  const model: TicketsModel = new TicketsModel({} as Postgres);
  let row: RunColumns;

  function toRun(columns: RunColumns): Run {
    const run: Run = model['toRun'](columns);

    return run;
  }

  beforeEach(function () {
    row = {
      id: randomUUID(),
      name: 'build',
      status: 'succeeded',
      attempt: 1,
      job_name: null,
      model: null,
      input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      cost_usd: null,
      started: null,
      finished: null,
      created: NOW,
      modified: NOW,
    };
  });

  it('should answer the usage under the report names, with its times', function () {
    const columns: RunColumns = {
      ...row,
      model: 'opus',
      input_tokens: 10,
      output_tokens: 0,
      cost_usd: 1.25,
      started: NOW + 1,
      finished: NOW + 2,
    };

    const run: Run = toRun(columns);

    expect(run).toStrictEqual({
      id: row.id,
      name: 'build',
      status: 'succeeded',
      attempt: 1,
      cost_usd: 1.25,
      usage: { model: 'opus', input_tokens: 10, output_tokens: 0, cost: 1.25 },
      started: NOW + 1,
      finished: NOW + 2,
      created: NOW,
      modified: NOW,
    });
  });

  it('should leave out usage and times while the runs row has none', function () {
    const run: Run = toRun(row);

    expect(run).toStrictEqual({
      id: row.id,
      name: 'build',
      status: 'succeeded',
      attempt: 1,
      created: NOW,
      modified: NOW,
    });
  });
});

describe('When the model lists overdue runs', function () {
  const REQUESTED_BEFORE: number = 1_000;
  const RUNNING_BEFORE: number = 2_000;
  // NOTE: the calls listOverdueRuns makes on the database, each answering the chain
  interface Chain {
    select: () => Chain;
    from: () => Chain;
    innerJoin: () => Chain;
    where: (condition: SQL) => Chain;
    limit: () => Promise<never[]>;
  }

  const dialect: PgDialect = new PgDialect();
  let where: SQL;
  let model: TicketsModel;

  // NOTE: a query chain that keeps the WHERE it is given and answers no rows
  function capture(): Postgres {
    const chain: Chain = {
      select: (): Chain => chain,
      from: (): Chain => chain,
      innerJoin: (): Chain => chain,
      where: (condition: SQL): Chain => {
        where = condition;

        return chain;
      },
      limit: async (): Promise<never[]> => [],
    };

    return chain as unknown as Postgres;
  }

  function paramsOf(condition: SQL): unknown[] {
    const { params }: Query = dialect.sqlToQuery(condition);

    return params;
  }

  beforeEach(function () {
    model = new TicketsModel(capture());
  });

  it('should look for requested runs created before their cutoff and running runs moved before theirs', async function () {
    await model.listOverdueRuns(REQUESTED_BEFORE, RUNNING_BEFORE);

    const params: unknown[] = paramsOf(where);

    expect(params).toEqual(
      expect.arrayContaining(['requested', REQUESTED_BEFORE, 'running', RUNNING_BEFORE]),
    );
  });

  // NOTE: so held runs never fill SWEEP_LIMIT
  it('should leave requested runs out of the query while they are held', async function () {
    await model.listOverdueRuns(undefined, RUNNING_BEFORE);

    const params: unknown[] = paramsOf(where);

    expect(params).toEqual(expect.arrayContaining(['running', RUNNING_BEFORE]));
    expect(params).not.toContain('requested');
  });
});
