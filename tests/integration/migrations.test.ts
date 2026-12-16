import { ScratchDatabase, SeededStation, findTag } from '../utils/migrations';
import { randomUUID as uuid } from 'crypto';

// NOTE: straight to Postgres, as no API runs a migration; the database is the test's own and dropped
describe('The runs migration on a database with runs', function () {
  const NOW: number = 1_797_000_000_000;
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

  let ticketId: string;
  let ended: SeededStation;
  let open: SeededStation;
  let malformed: SeededStation;
  let textCost: SeededStation;
  let negativeCost: SeededStation;

  beforeAll(async function () {
    ticketId = uuid();
    ended = {
      id: uuid(),
      ticket_id: ticketId,
      status: 'failed',
      attempt: 1,
      output: { status: 'failed', usage },
      created: NOW - 2_000,
      modified: NOW - 1_000,
    };
    malformed = {
      id: uuid(),
      ticket_id: ticketId,
      status: 'failed',
      attempt: 2,
      output: { status: 'failed', usage: { cost: 0.5, input_tokens: 1.5, output_tokens: 4000.0 } },
      created: NOW - 900,
      modified: NOW - 800,
    };
    textCost = {
      id: uuid(),
      ticket_id: ticketId,
      status: 'failed',
      attempt: 3,
      output: { status: 'failed', usage: { cost: 'a lot', input_tokens: 5, model: 'opus' } },
      created: NOW - 700,
      modified: NOW - 650,
    };
    negativeCost = {
      id: uuid(),
      ticket_id: ticketId,
      status: 'failed',
      attempt: 4,
      output: { status: 'failed', usage: { cost: -1, input_tokens: 5, model: 'opus' } },
      created: NOW - 600,
      modified: NOW - 550,
    };
    open = {
      id: uuid(),
      ticket_id: ticketId,
      status: 'running',
      attempt: 5,
      output: null,
      created: NOW - 500,
      modified: NOW - 400,
    };

    await scratch.create();
    await scratch.migrateBefore(runsTag);
    await scratch.insertTicket(ticketId, 'GM-1', NOW);
    await scratch.insertStation(ended);
    await scratch.insertStation(malformed);
    await scratch.insertStation(textCost);
    await scratch.insertStation(negativeCost);
    await scratch.insertStation(open);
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

  it('should keep every run with its ticket key, fill in the cost from its output and finished for ended runs', async function () {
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

    const rows: Record<string, unknown>[] = await scratch.listRuns();

    // NOTE: pg answers bigint and numeric as strings
    expect(rows).toEqual([
      {
        ...ended,
        name: 'plan',
        reason: null,
        ticket_key: 'GM-1',
        ...empty,
        model: 'claude-opus-5-5',
        input_tokens: '120000',
        output_tokens: '4000',
        reasoning_tokens: '0',
        cache_read_tokens: '10',
        cache_write_tokens: '20',
        cost_usd: '1.250000',
        created: String(ended.created),
        modified: String(ended.modified),
        finished: String(ended.modified),
      },
      {
        ...malformed,
        name: 'plan',
        reason: null,
        ticket_key: 'GM-1',
        ...empty,
        cost_usd: '0.500000',
        output_tokens: '4000',
        created: String(malformed.created),
        modified: String(malformed.modified),
        finished: String(malformed.modified),
      },
      ...[textCost, negativeCost].map((skipped) => ({
        ...skipped,
        name: 'plan',
        reason: null,
        ticket_key: 'GM-1',
        ...empty,
        created: String(skipped.created),
        modified: String(skipped.modified),
        finished: String(skipped.modified),
      })),
      {
        ...open,
        name: 'plan',
        reason: null,
        ticket_key: 'GM-1',
        ...empty,
        created: String(open.created),
        modified: String(open.modified),
        finished: null,
      },
    ]);
  });
});
