import { RunColumns, StationRecord } from '../../src/servers/tickets/tickets.types';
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
      cost_usd: null,
      job_name: null,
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
