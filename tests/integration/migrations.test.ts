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

  it('should rename stations to runs', async function () {
    const hasStations: boolean = await scratch.hasTable('stations');
    const hasRuns: boolean = await scratch.hasTable('runs');

    expect({ hasStations, hasRuns }).toEqual({ hasStations: false, hasRuns: true });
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
