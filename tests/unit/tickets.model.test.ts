import { RunColumns, StationRecord, Run } from '../../src/servers/tickets/tickets.types';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Postgres } from '../../src/integrations/postgres';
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
