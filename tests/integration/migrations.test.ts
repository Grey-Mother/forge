import { ScratchDatabase, SeededStation, findTag } from '../utils/migrations';
import { SeededArtifact } from '../utils/migrations';
import { randomUUID as uuid } from 'crypto';

// NOTE: straight to Postgres, as no API runs a migration; the database is the test's own and dropped
describe('The runs migration on a database with stations', function () {
  const NOW: number = 1_797_000_000_000;
  const KEY: string = 'GM-1';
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

  // NOTE: the usage columns of a runs row, as a run without usage has them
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

  let scratch: ScratchDatabase;
  let runsTag: string;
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

  // NOTE: the runs row the migration gives a seeded station; pg answers bigint and numeric as strings
  function expectedRow(
    seeded: SeededStation,
    overrides: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const row: Record<string, unknown> = {
      id: seeded.id,
      ticket_id: seeded.ticket_id,
      ticket_key: KEY,
      name: 'plan',
      attempt: seeded.attempt,
      status: seeded.status,
      ...empty,
      created: String(seeded.created),
      finished: String(seeded.modified),
      ...overrides,
    };

    return row;
  }

  beforeAll(async function () {
    scratch = new ScratchDatabase();
    runsTag = findTag('runs');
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

  it('should keep stations as it is and add runs as a table of its own', async function () {
    const stations: string | null = await scratch.getKind('stations');
    const runs: string | null = await scratch.getKind('runs');
    const kept: number = await scratch.countStations();

    expect({ stations, runs, kept }).toEqual({ stations: 'r', runs: 'r', kept: 5 });
  });

  it('should give every station a runs row with its ticket key, a valid cost from its output, started while running and finished once ended', async function () {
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
      expectedRow(open, { started: String(open.modified), finished: null }),
    ]);
  });
});

// NOTE: straight to Postgres, as no API runs a migration; the database is the test's own and dropped
describe('The single_runs_table migration on a database with stations and runs', function () {
  const NOW: number = 1_797_000_000_000;
  const ticketId: string = uuid();
  const deletedId: string = uuid();
  const output: Record<string, unknown> = { usage: { cost: 1.25, model: 'opus' }, summary: 'Done' };
  let scratch: ScratchDatabase;
  let kept: SeededStation;
  let stale: SeededStation;
  let missing: SeededStation;
  let orphan: SeededStation;
  let open: SeededStation;

  function seed(attempt: number, change: Partial<SeededStation> = {}): SeededStation {
    const station: SeededStation = {
      id: uuid(),
      ticket_id: ticketId,
      status: 'succeeded',
      attempt,
      output,
      created: NOW + attempt,
      modified: NOW + 500 + attempt,
      ...change,
    };

    return station;
  }

  beforeAll(async function () {
    const tag: string = findTag('single_runs_table');

    kept = seed(1);
    stale = seed(2, { status: 'running', output: null });
    missing = seed(3);
    orphan = seed(4, { ticket_id: deletedId });
    open = seed(5, { ticket_id: deletedId, status: 'running', output: null });
    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrateBefore(findTag('runs'));
    await scratch.insertTicket(ticketId, 'GM-1', NOW);
    await scratch.insertTicket(deletedId, 'GM-2', NOW);

    for (const station of [kept, stale, missing, orphan, open]) {
      await scratch.insertStation(station);
    }

    await scratch.insertPullRequest(ticketId, kept.id);

    // NOTE: every migration from runs up to this one, on the seeded rows
    await scratch.migrateBetween(findTag('runs'), tag);
    await scratch.deleteRun(missing.id);
    await scratch.endStation(stale.id, output, NOW + 900);
    await scratch.deleteTicket(deletedId);
    await scratch.migrate(tag);
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should drop stations and keep each pull request on its run', async function () {
    expect(await scratch.getKind('stations')).toBeNull();
    expect(await scratch.listPullRequestRuns()).toEqual([kept.id]);
  });

  it('should hold every run whole: a stale row ended, a missing one added, and those of a deleted ticket kept and ended', async function () {
    const rows: Record<string, unknown>[] = await scratch.listRuns();
    const ended: Record<string, unknown> = {
      station: 'plan',
      status: 'succeeded',
      cost_usd: '1.250000',
      model: 'opus',
    };

    const times = (modified: number): Record<string, string> => ({
      finished: String(modified),
      modified: String(modified),
    });

    expect(rows).toMatchObject([
      { ...ended, id: kept.id, ticket_id: ticketId, output, ...times(kept.modified) },
      { ...ended, id: stale.id, ticket_id: ticketId, output, ...times(NOW + 900) },
      { ...ended, id: missing.id, ticket_key: 'GM-1', output, ...times(missing.modified) },
      { ...ended, id: orphan.id, ticket_id: null, output: null, ...times(orphan.modified) },
      { id: open.id, ticket_id: null, status: 'failed', ...times(open.modified) },
    ]);
  });
});

// NOTE: straight to Postgres, as no API runs a migration; the database is the test's own and dropped
describe('The artifacts_content migration on a database with artifacts', function () {
  const NOW: number = 1_797_000_000_000;

  let scratch: ScratchDatabase;
  let plan: SeededArtifact;
  let link: SeededArtifact;

  // NOTE: an artifact row as the migration leaves it: its url is its content, and it has no url
  function expectedRow(seeded: SeededArtifact): Record<string, unknown> {
    const { id, type, name, url, created }: SeededArtifact = seeded;
    const row: Record<string, unknown> = {
      id,
      type,
      name,
      content: url,
      user_id: '*',
      created: String(created),
      modified: String(created),
    };

    return row;
  }

  beforeAll(async function () {
    const tag: string = findTag('artifacts_content');

    scratch = new ScratchDatabase();
    plan = {
      id: uuid(),
      type: 'plan',
      name: 'Plan',
      url: `https://claude.ai/${uuid()}`,
      created: NOW,
    };

    link = {
      id: uuid(),
      type: 'link',
      name: 'Link',
      url: `s3://plans/${uuid()}`,
      created: NOW + 1,
    };

    await scratch.create();
    await scratch.migrateBefore(tag);
    await scratch.insertArtifact(plan);
    await scratch.insertArtifact(link);
    await scratch.migrate(tag);
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should keep every artifact with its old url as its content, and drop the url column', async function () {
    const rows: Record<string, unknown>[] = await scratch.listArtifacts();

    expect(rows).toEqual([expectedRow(plan), expectedRow(link)]);
  });
});

// NOTE: straight to Postgres, as forge itself never saves such an email
describe('The users migration', function () {
  let scratch: ScratchDatabase;

  beforeAll(async function () {
    const usersTag: string = findTag('users');

    scratch = new ScratchDatabase();

    await scratch.create();
    await scratch.migrateBefore(usersTag);
    await scratch.migrate(usersTag);
  });

  afterAll(async function () {
    await scratch.drop();
  });

  it('should refuse an email that is not in lower case, which no sign-in would find', async function () {
    await expect(scratch.insertUser('Maya@example.com')).rejects.toThrow('users_email_lower_check');
    await expect(scratch.insertUser('maya@example.com')).resolves.toBeUndefined();
  });
});
