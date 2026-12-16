import { ScratchDatabase, SeededStation, findTag } from '../utils/migrations';
import { randomUUID as uuid } from 'crypto';

// NOTE: straight to Postgres, as no API runs a migration; the database is the test's own and dropped
describe('The runs migration on a database with runs', function () {
  const NOW: number = 1_797_000_000_000;
  const KEY: string = 'GM-1';
  const scratch: ScratchDatabase = new ScratchDatabase();
  const runsTag: string = findTag('runs');
  const usage: Record<string, unknown> = {
    model: 'claude-opus-5-5',
    steps: 12,
    input_tokens: 120_000,
    output_tokens: 4_000,
    reasoning_tokens: 0,
    cache_read_tokens: 10,
    cache_write_tokens: 20,
    cost: 1.25,
  };

  // NOTE: the columns 0001 adds, as a run without usage has them
  const empty: Record<string, unknown> = {
    job_name: null,
    model: null,
    input_tokens: null,
    output_tokens: null,
    reasoning_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
    cost_usd: null,
    started: null,
  };

  let ticketId: string;
  let ended: SeededStation;
  let malformed: SeededStation;
  let textCost: SeededStation;
  let negativeCost: SeededStation;
  let open: SeededStation;

  // NOTE: a run of the ticket, the attempt-th, ended failed unless output is null
  function buildStation(attempt: number, output: Record<string, unknown> | null): SeededStation {
    const created: number = NOW - 1_000 * (10 - attempt);
    const status: string = output ? 'failed' : 'running';
    const station: SeededStation = {
      id: uuid(),
      ticket_id: ticketId,
      status,
      attempt,
      output,
      created,
      modified: created + 500,
    };

    return station;
  }

  // NOTE: the row 0001 leaves of a seeded run; pg answers bigint and numeric as strings
  function expectedRow(
    seeded: SeededStation,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const row: Record<string, unknown> = {
      ...seeded,
      name: 'plan',
      reason: null,
      ticket_key: KEY,
      ...empty,
      created: String(seeded.created),
      modified: String(seeded.modified),
      finished: String(seeded.modified),
      ...overrides,
    };

    return row;
  }

  beforeAll(async function () {
    ticketId = uuid();
    ended = buildStation(1, { status: 'failed', usage });
    malformed = buildStation(2, { usage: { cost: 0.5, input_tokens: 1.5, output_tokens: 4000.0 } });
    textCost = buildStation(3, { usage: { cost: 'a lot', input_tokens: 5, model: 'opus' } });
    negativeCost = buildStation(4, { usage: { cost: -1, input_tokens: 5, model: 'opus' } });
    open = buildStation(5, null);

    await scratch.create();
    await scratch.migrateBefore(runsTag);
    await scratch.insertTicket(ticketId, KEY, NOW);

    for (const station of [ended, malformed, textCost, negativeCost, open]) {
      await scratch.insertStation(station);
    }

    await scratch.migrate(runsTag);
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should rename stations to runs and leave stations as a view for the previous version', async function () {
    const stations: string | null = await scratch.getKind('stations');
    const runs: string | null = await scratch.getKind('runs');

    expect({ stations, runs }).toEqual({ stations: 'v', runs: 'r' });
  });

  it('should keep every run with its ticket key, fill in a valid cost from its output and finished for ended runs', async function () {
    const rows: Record<string, unknown>[] = await scratch.listRuns();

    expect(rows).toEqual([
      expectedRow(ended, {
        model: 'claude-opus-5-5',
        input_tokens: '120000',
        output_tokens: '4000',
        reasoning_tokens: '0',
        cache_read_tokens: '10',
        cache_write_tokens: '20',
        cost_usd: '1.250000',
      }),
      expectedRow(malformed, { cost_usd: '0.500000', output_tokens: '4000' }),
      expectedRow(textCost),
      expectedRow(negativeCost),
      expectedRow(open, { finished: null }),
    ]);
  });
});

// NOTE: the previous version's pods serve until the rollout ends, so they still write runs as stations
describe('The previous version on a database after the runs migration', function () {
  const NOW: number = 1_797_000_000_000;
  const KEY: string = 'GM-2';
  const scratch: ScratchDatabase = new ScratchDatabase();
  const runsTag: string = findTag('runs');

  let ticketId: string;

  // NOTE: a run as the previous version inserts it: no ticket_key, started or finished
  function buildStation(attempt: number, status: string): SeededStation {
    const station: SeededStation = {
      id: uuid(),
      ticket_id: ticketId,
      status,
      attempt,
      output: null,
      created: NOW + attempt,
      modified: NOW + attempt,
    };

    return station;
  }

  beforeAll(async function () {
    ticketId = uuid();

    await scratch.create();
    await scratch.migrateBefore(runsTag);
    await scratch.migrate(runsTag);
    await scratch.insertTicket(ticketId, KEY, NOW);
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should give a run it inserts the key of its ticket', async function () {
    const station: SeededStation = buildStation(1, 'succeeded');

    await scratch.insertStation(station);

    const row: Record<string, unknown> = await scratch.getRun(station.id);

    expect(row.ticket_key).toBe(KEY);
  });

  it('should time a run it starts and ends from its modified', async function () {
    const station: SeededStation = buildStation(2, 'requested');

    await scratch.insertStation(station);
    await scratch.updateStation(station.id, 'running', NOW + 100);
    await scratch.updateStation(station.id, 'failed', NOW + 200);

    const row: Record<string, unknown> = await scratch.getRun(station.id);

    expect(row).toEqual(
      expect.objectContaining({
        status: 'failed',
        started: String(NOW + 100),
        finished: String(NOW + 200),
      }),
    );
  });

  it('should end the open run of a ticket it deletes and keep the run', async function () {
    const station: SeededStation = buildStation(3, 'running');

    await scratch.insertStation(station);
    await scratch.deleteTicket(ticketId);

    const row: Record<string, unknown> = await scratch.getRun(station.id);

    expect(row).toEqual(
      expect.objectContaining({
        ticket_id: null,
        ticket_key: KEY,
        status: 'failed',
        reason: 'ticket deleted',
        finished: expect.any(String),
      }),
    );
    expect(row.finished).toBe(row.modified);
  });
});
