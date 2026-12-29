import { buildLinkedTicket, buildPullRequest, buildTicketColumns } from '../utils/builders';
import { PullRequestRow, GateRow } from '../../src/integrations/postgres/postgres.types';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import * as Types from '../../src/servers/tickets/tickets.types';
import { Pagination } from '../../src/middlewares/paginate';
import { Postgres } from '../../src/integrations/postgres';
import { buildReportedPart } from '../utils/builders';
import { Runs } from '../../src/helpers/constants';
import { PgDialect } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { Query, SQL } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { vi } from 'vitest';

// NOTE: env.ts hard-exits when a var is missing (no .env in CI)
vi.mock('../../src/helpers/env', () => ({
  env: { TICKET_KEY_PREFIX: 'GM', GITHUB_ORG: 'Grey-Mother' },
}));

describe('When the model maps a row to a ticket', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);

  function toFields(organization: string | null): Types.TicketFields {
    const row: Types.TicketColumns = buildTicketColumns({ organization });

    const fields: Types.TicketFields = model['toFields']({ ticket: row, gate: null });

    return fields;
  }

  it('should answer the organization the row holds', function () {
    expect(toFields('second-org').organization).toBe('second-org');
  });

  it('should answer GITHUB_ORG, in lower case, for a row an older pod saved without one', function () {
    expect(toFields(null).organization).toBe('grey-mother');
  });
});

describe('When the model marks the tasks that waited for a deleted one', function () {
  it('should set start_by_hand alone, on the tasks of its epic that wait for it', async function () {
    const ticketId: string = randomUUID();
    const statements: { sql: string; params: unknown[] }[] = [];
    const db: Postgres = drizzle(
      async (text: string, values: unknown[]): Promise<{ rows: never[] }> => {
        statements.push({ sql: text, params: values });

        return { rows: [] };
      },
    ) as unknown as Postgres;

    await new TicketsModel(db).markStartByHand(ticketId);

    expect(statements).toEqual([
      {
        sql:
          'update "tickets" set "start_by_hand" = $1 where ("tickets"."parent_id" in ' +
          '(select "parent_id" from "tickets" where "tickets"."id" = $2) and "tickets"."id" in ' +
          '(select "ticket_id" from "ticket_waits" where "ticket_waits"."waits_for_id" = $3))',
        params: [true, ticketId, ticketId],
      },
    ]);
  });
});

describe('When the model reads epics and their tasks', function () {
  const dialect: PgDialect = new PgDialect();
  const epicCost: number = 0.4;

  let model: TicketsModel;
  let selected: Record<string, SQL>;
  let answers: unknown[][];

  // NOTE: a query chain that answers the next of `answers` each time it is awaited, and keeps its last select
  function chainOf(): Postgres {
    const chain: Postgres = new Proxy({} as Postgres, {
      get: (_target, method: string) => {
        if (method === 'then') {
          return (resolve: (rows: unknown[]) => void): void => resolve(answers.shift() ?? []);
        }

        return (fields: Record<string, SQL>): Postgres => {
          if (method === 'select') selected = fields;

          return chain;
        };
      },
    });

    return chain;
  }

  function countedOf(
    ticket: Partial<Types.TicketColumns> = {},
    gate: Partial<GateRow> | null = null,
  ): Types.CountedTicket {
    const row: Types.CountedTicket = {
      ticket: buildTicketColumns(ticket),
      gate: gate && ({ id: randomUUID(), created: Date.now(), ...gate } as GateRow),
      cost_usd: epicCost,
      total: 1,
    };

    return row;
  }

  function partOf(parent_id: string, overrides: Partial<Types.PartRow> = {}): Types.PartRow {
    const { id, key, title, status, station, repositories }: Types.TicketColumns =
      buildTicketColumns();

    const part: Types.PartRow = {
      id,
      key,
      title,
      status,
      station,
      repositories,
      parent_id,
      part_number: 1,
      start_by_hand: false,
      cost_usd: 0,
      waits: [],
      ...overrides,
    };

    return part;
  }

  // NOTE: the answers of the page, its pull requests and the two sides of its links come before the family's
  async function list(
    rows: Types.CountedTicket[],
    ...family: unknown[][]
  ): Promise<Types.TicketSummary[]> {
    answers = [rows, [], [], [], ...family];

    const { data }: Types.TicketPage = await model.list({}, {
      limit: 25,
      offset: 0,
      sort: 'asc',
      sortBy: 'created',
    } as Pagination);

    return data;
  }

  beforeEach(function () {
    answers = [];
    model = new TicketsModel(chainOf());
  });

  it('should show none of the fields on an ordinary ticket', async function () {
    const [ticket]: Types.TicketSummary[] = await list([countedOf()]);
    const shown: string[] = Object.keys(ticket);

    expect(shown).toEqual(
      expect.not.arrayContaining([
        'parent',
        'part_number',
        'start_by_hand',
        'parts_paused',
        'parts_progress',
        'proposed_parts',
        'parts',
      ]),
    );
  });

  it.each<{ name: string; epics: number }>([
    { name: 'one epic', epics: 1 },
    { name: 'five epics', epics: 5 },
  ])(
    'should read the tasks of a page with $name in one query, each with its own',
    async function ({ epics }) {
      const rows: Types.CountedTicket[] = Array.from({ length: epics }, () => countedOf());
      const parts: Types.PartRow[] = rows.map(({ ticket }) => partOf(ticket.id));
      const page: Types.TicketSummary[] = await list(rows, parts, [{ unread: true }]);
      const totals: (number | undefined)[] = page.map((ticket) => ticket.parts_progress?.total);

      expect(totals).toEqual(rows.map(() => 1));
      // NOTE: the family's second answer is left, so exactly one query followed the page's own four
      expect(answers).toEqual([[{ unread: true }]]);
    },
  );

  it('should count the tasks of an epic, and add their cost to its own', async function () {
    const epic: Types.CountedTicket = countedOf({ parts_paused: true });
    const { id }: Types.TicketColumns = epic.ticket;
    const parts: Types.PartRow[] = [
      partOf(id, { status: 'done', station: 'deploy', cost_usd: 0.1 }),
      partOf(id, { status: 'cancelled', cost_usd: 0.2 }),
      partOf(id, { status: 'in_progress', station: 'build' }),
      partOf(id, { status: 'failed', station: 'build' }),
      partOf(randomUUID(), { status: 'failed', cost_usd: 5 }),
    ];

    const [ticket]: Types.TicketSummary[] = await list([epic], parts);

    expect(ticket).toMatchObject({
      cost_usd: epicCost,
      parts_paused: true,
      parts_progress: {
        total: 4,
        done: 1,
        cancelled: 1,
        running: 1,
        needs_person: 1,
        cost_usd: 0.7,
      },
    });
  });

  it('should round the sum of the costs, as a sum of floats drifts', async function () {
    const epic: Types.CountedTicket = { ...countedOf(), cost_usd: 0 };
    const { id }: Types.TicketColumns = epic.ticket;
    const parts: Types.PartRow[] = [partOf(id, { cost_usd: 0.1 }), partOf(id, { cost_usd: 0.2 })];
    const [ticket]: Types.TicketSummary[] = await list([epic], parts);

    expect(ticket.parts_progress?.cost_usd).toBe(0.3);
  });

  it("should answer a task as an ordinary ticket when its epic's tasks are gone by the second read", async function () {
    const parent: Types.ParentRow = {
      id: randomUUID(),
      key: 'GM-41',
      title: 'Epic',
      status: 'in_progress',
      parts_total: null,
    };

    const task: Types.CountedTicket = countedOf({ parent_id: parent.id, part_number: 1 });
    const [ticket]: Types.TicketSummary[] = await list([task], [], [parent]);

    expect(ticket).not.toHaveProperty('parent');
    expect(ticket).not.toHaveProperty('part_number');
  });

  it('should show a task with its epic, and start_by_hand only when it is', async function () {
    const parent: Types.ParentRow = {
      id: randomUUID(),
      key: 'GM-41',
      title: 'Epic',
      status: 'in_progress',
      parts_total: 4,
    };

    const shared: Partial<Types.TicketColumns> = { parent_id: parent.id };
    const [byHand, alone]: Types.TicketSummary[] = await list(
      [
        countedOf({ ...shared, part_number: 3, start_by_hand: true }),
        countedOf({ ...shared, part_number: 4 }),
      ],
      [],
      [parent],
    );

    expect(byHand).toMatchObject({ parent, part_number: 3, start_by_hand: true });
    expect(alone).toMatchObject({ parent, part_number: 4 });
    expect(alone).not.toHaveProperty('start_by_hand');
  });

  it('should answer a task whose epic was deleted as an ordinary ticket', async function () {
    const [ticket]: Types.TicketSummary[] = await list([
      countedOf({ parent_id: null, part_number: 3, start_by_hand: true }),
    ]);

    expect(ticket).not.toHaveProperty('part_number');
    expect(ticket).not.toHaveProperty('start_by_hand');
  });

  it('should show the parts of a plan at its gate, with the defaults and without other fields', async function () {
    const row: Types.CountedTicket = countedOf({}, { kind: 'plan_approval' });
    const { id }: Types.TicketColumns = row.ticket;
    const parts: Record<string, unknown>[] = [
      buildReportedPart({ size: 'small' }),
      buildReportedPart({ waits_for: [1], start_by_hand: true }),
    ];

    const [ticket]: Types.TicketSummary[] = await list([row], [], [{ ticket_id: id, parts }]);
    const shown: object = { title: parts[0].title, repositories: ['Grey-Mother/forge'] };

    expect(ticket.proposed_parts).toEqual([
      { ...shown, number: 1, waits_for: [], start_by_hand: false },
      { ...shown, number: 2, waits_for: [1], start_by_hand: true },
    ]);
  });

  it.each<{ name: string; parts: unknown }>([
    { name: 'none', parts: null },
    { name: 'an empty list', parts: [] },
    { name: 'a text', parts: 'two parts' },
    { name: 'parts without a title', parts: [{ repositories: [] }] },
    { name: 'a wait that is no whole number', parts: [buildReportedPart({ waits_for: [1.5] })] },
  ])('should show no parts when the plan holds $name', async function ({ parts }) {
    const row: Types.CountedTicket = countedOf({}, { kind: 'plan_approval' });
    const [ticket]: Types.TicketSummary[] = await list(
      [row],
      [],
      [{ ticket_id: row.ticket.id, parts }],
    );

    expect(ticket).not.toHaveProperty('proposed_parts');
  });

  it('should read no plan of a ticket at another gate', async function () {
    await list([countedOf({}, { kind: 'budget' })], [], [{ unread: true }]);

    expect(answers).toEqual([[{ unread: true }]]);
  });

  it('should name every table in the waits of a task, as "id" alone would mean the inner one', async function () {
    await model['listPartRows']([randomUUID()]);

    const { sql: waits }: Query = dialect.sqlToQuery(selected.waits);

    expect(waits).toContain('"ticket_waits"."ticket_id" = "tickets"."id"');
    expect(waits).toContain('"waited"."parent_id" = "tickets"."parent_id"');
  });

  it.each<{ name: string; part: Partial<Types.PartRow>; expected: boolean }>([
    { name: 'failed', part: { status: 'failed', station: 'build' }, expected: true },
    { name: 'waiting', part: { status: 'waiting', station: 'review' }, expected: true },
    {
      name: 'in the backlog, waiting for a cancelled one',
      part: {
        waits: [
          { status: 'done', part_number: 1 },
          { status: 'cancelled', part_number: 2 },
        ],
      },
      expected: true,
    },
    {
      name: 'started by hand, waiting for a cancelled one',
      part: { start_by_hand: true, waits: [{ status: 'cancelled', part_number: 1 }] },
      expected: true,
    },
    {
      name: 'in the backlog, waiting for a cancelled one outside the epic',
      part: { waits: [{ status: 'cancelled', part_number: null }] },
      expected: true,
    },
    {
      name: 'started by hand, with everything it waits for done',
      part: { start_by_hand: true, waits: [{ status: 'done', part_number: 1 }] },
      expected: true,
    },
    { name: 'started by hand, waiting for none', part: { start_by_hand: true }, expected: true },
    {
      name: 'started by hand, waiting for one that is not done',
      part: {
        start_by_hand: true,
        waits: [
          { status: 'done', part_number: 1 },
          { status: 'in_progress', part_number: null },
        ],
      },
      expected: false,
    },
    {
      name: 'not started by hand, with everything it waits for done',
      part: { waits: [{ status: 'done', part_number: 1 }] },
      expected: false,
    },
    {
      name: 'in progress',
      part: {
        status: 'in_progress',
        station: 'build',
        start_by_hand: true,
        waits: [{ status: 'cancelled', part_number: 1 }],
      },
      expected: false,
    },
    {
      name: 'done',
      part: { status: 'done', station: 'deploy', start_by_hand: true },
      expected: false,
    },
    { name: 'cancelled', part: { status: 'cancelled', start_by_hand: true }, expected: false },
  ])(
    'should say $expected for needs_person of a task that is $name',
    function ({ part, expected }) {
      const [{ needs_person }]: Types.TicketPart[] = model['toParts']([partOf(randomUUID(), part)]);

      expect(needs_person).toBe(expected);
    },
  );

  it('should answer what a task waits for by number, without the tickets outside the epic', function () {
    const waits: Types.PartRow['waits'] = [
      { status: 'done', part_number: 3 },
      { status: 'done', part_number: null },
      { status: 'done', part_number: 1 },
    ];

    const [{ waits_for }]: Types.TicketPart[] = model['toParts']([partOf(randomUUID(), { waits })]);

    expect(waits_for).toEqual([1, 3]);
  });
});

describe('When the model maps the links of a ticket', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);

  function rowOf(ticket_id: string, key: string): Types.LinkRow {
    const row: Types.LinkRow = { ticket_id, linked: buildLinkedTicket({ key }) };

    return row;
  }

  it('should answer its own links alone, by the number in the key', function () {
    const ticketId: string = randomUUID();
    const [tenth, other, ninth]: Types.LinkRow[] = [
      rowOf(ticketId, 'GM-10'),
      rowOf(randomUUID(), 'GM-1'),
      rowOf(ticketId, 'GM-9'),
    ];

    const linked: Types.LinkedTicket[] = model['linkedOf'](ticketId, [tenth, other, ninth]);

    expect(linked).toEqual([ninth.linked, tenth.linked]);
  });
});

describe('When the model maps a run to its summary', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);
  let row: Types.RunColumns;

  function toRecord(columns: Types.RunColumns): Types.RunSummary {
    const record: Types.RunSummary = model['toRunSummary'](columns);

    return record;
  }

  beforeEach(function () {
    const now: number = Date.now();

    row = {
      id: randomUUID(),
      station: 'build',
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
      paid_by: null,
      fallback_reason: null,
      token_given: null,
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
    const { id, station, status, attempt, created }: Types.RunColumns = row;
    const record: Types.RunSummary = toRecord({ ...row, cost_usd });

    expect(record).toStrictEqual({
      id,
      station,
      status,
      attempt,
      created: new Date(created).toISOString(),
      ...expected,
    });
  });

  it('should tell when the run started and finished', function () {
    const { created }: Types.RunColumns = row;
    const record: Types.RunSummary = toRecord({
      ...row,
      started: created + 1,
      finished: created + 2,
    });

    expect(record).toMatchObject({
      created: new Date(created).toISOString(),
      started: new Date(created + 1).toISOString(),
      finished: new Date(created + 2).toISOString(),
    });
  });
});

describe('When the model maps a row to a run', function () {
  const NOW: number = 10_000_000;
  const model: TicketsModel = new TicketsModel({} as Postgres);
  let row: Types.RunColumns;

  function toRun(columns: Types.RunColumns): Types.Run {
    const run: Types.Run = model['toRun'](columns);

    return run;
  }

  beforeEach(function () {
    row = {
      id: randomUUID(),
      station: 'build',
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
      paid_by: null,
      fallback_reason: null,
      token_given: null,
      started: null,
      finished: null,
      created: NOW,
      modified: NOW,
    };
  });

  it('should answer the usage under the report names, with its times', function () {
    const columns: Types.RunColumns = {
      ...row,
      model: 'opus',
      input_tokens: 10,
      output_tokens: 0,
      cost_usd: 1.25,
      started: NOW + 1,
      finished: NOW + 2,
    };

    const run: Types.Run = toRun(columns);

    expect(run).toStrictEqual({
      id: row.id,
      station: 'build',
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

  it('should leave out usage and times while the row has none', function () {
    const run: Types.Run = toRun(row);

    expect(run).toStrictEqual({
      id: row.id,
      station: 'build',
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
  const POSTING_BEFORE: number = 4_000;
  const PLAN_BEFORE: number = 3_000;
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
    await model.listOverdueRuns({
      requested: REQUESTED_BEFORE,
      requestedOnPlan: PLAN_BEFORE,
      running: RUNNING_BEFORE,
      posting: POSTING_BEFORE,
    });

    const params: unknown[] = paramsOf(where);

    expect(params).toEqual(
      expect.arrayContaining([
        'requested',
        REQUESTED_BEFORE,
        'running',
        RUNNING_BEFORE,
        'deploy',
        POSTING_BEFORE,
      ]),
    );
  });

  // NOTE: so held runs never fill SWEEP_LIMIT
  it('should look only for requested runs on an AI plan while the others are held', async function () {
    await model.listOverdueRuns({
      requested: undefined,
      requestedOnPlan: PLAN_BEFORE,
      running: RUNNING_BEFORE,
      posting: POSTING_BEFORE,
    });

    const params: unknown[] = paramsOf(where);

    expect(params).toEqual(
      expect.arrayContaining(['requested', 'plan', PLAN_BEFORE, 'running', RUNNING_BEFORE]),
    );
    expect(params.filter((param) => param === 'requested')).toHaveLength(1);
  });
});

describe('When the model raises a ticket cost cap', function () {
  // NOTE: the calls raiseCostCap makes on the database, each answering the chain
  interface Chain {
    update: () => Chain;
    set: (values: { cost_cap_usd: SQL }) => Chain;
    where: () => Promise<void>;
  }

  const dialect: PgDialect = new PgDialect();
  let cap: SQL;
  let model: TicketsModel;

  // NOTE: an update chain that keeps the cap it is set to
  function capture(): Postgres {
    const chain: Chain = {
      update: (): Chain => chain,
      set: ({ cost_cap_usd }: { cost_cap_usd: SQL }): Chain => {
        cap = cost_cap_usd;

        return chain;
      },
      where: async (): Promise<void> => undefined,
    };

    return chain as unknown as Postgres;
  }

  beforeEach(function () {
    model = new TicketsModel(capture());
  });

  // NOTE: past numeric(12, 6) the update would fail, and the gate could never be approved
  it("should add the step to the spend, at most the column's largest value", async function () {
    await model.raiseCostCap(randomUUID(), 1_000);

    const { sql: text, params }: Query = dialect.sqlToQuery(cap);

    expect(text).toMatch(
      /^least\(coalesce\(\(select sum\("runs"\."cost_usd"\) .+\), 0\) \+ \$1, \$2\)$/,
    );
    expect(params).toEqual([1_000, Runs.MAX_COST_USD]);
  });
});

describe('When the model saves the merge conflict of a pull request', function () {
  const NOW: number = 1_000;
  const ERROR: string = 'it conflicts with its base branch main';

  // NOTE: the calls an update makes on the database, each answering the chain
  interface Chain {
    update: () => Chain;
    set: (values: Partial<PullRequestRow>) => Chain;
    where: (condition: SQL) => Promise<void>;
  }

  // NOTE: the calls an insert makes, ending in what a row that exists is updated to
  interface InsertChain {
    insert: () => InsertChain;
    values: () => InsertChain;
    onConflictDoUpdate: (config: { set: Partial<PullRequestRow> }) => Promise<void>;
  }

  const dialect: PgDialect = new PgDialect();

  let saved: Partial<PullRequestRow>;
  let where: SQL;
  let pullRequestId: string;
  let model: TicketsModel;

  // NOTE: the ids the update was for
  function updatedIds(): unknown[] {
    const { params }: Query = dialect.sqlToQuery(where);

    return params;
  }

  // NOTE: an update chain that keeps the values and the WHERE it is given
  function capture(): Postgres {
    const chain: Chain = {
      update: (): Chain => chain,
      set: (values: Partial<PullRequestRow>): Chain => {
        saved = values;

        return chain;
      },
      where: async (condition: SQL): Promise<void> => {
        where = condition;
      },
    };

    return chain as unknown as Postgres;
  }

  beforeEach(function () {
    vi.useFakeTimers({ now: NOW });
    pullRequestId = randomUUID();
    model = new TicketsModel(capture());
  });

  afterEach(function () {
    vi.useRealTimers();
  });

  it('should leave the merge error as it is without a reason to save', async function () {
    await model.setConflict(pullRequestId, 'main');

    expect(saved).toEqual({ conflicts_with: 'main', modified: NOW });
    expect(updatedIds()).toEqual([pullRequestId]);
  });

  it('should save why no run starts for it', async function () {
    await model.setConflict(pullRequestId, 'main', ERROR);

    expect(saved).toEqual({ conflicts_with: 'main', merge_error: ERROR, modified: NOW });
  });

  it.each<{ name: string; clearError: boolean; expected: Partial<PullRequestRow> }>([
    {
      name: 'and its merge error',
      clearError: true,
      expected: { conflicts_with: null, merge_error: null, modified: NOW },
    },
    {
      name: 'and keep another merge error',
      clearError: false,
      expected: { conflicts_with: null, modified: NOW },
    },
  ])('should clear the conflict $name', async function ({ clearError, expected }) {
    await model.clearConflict(pullRequestId, clearError);

    expect(saved).toEqual(expected);
    expect(updatedIds()).toEqual([pullRequestId]);
  });

  it('should clear the conflict of one that merged', async function () {
    await model.setMerged(randomUUID());

    expect(saved).toEqual({
      merged: expect.any(SQL),
      merge_error: null,
      conflicts_with: null,
      modified: NOW,
    });
  });

  it('should clear the conflict once a build reports the pull request', async function () {
    let updated: Partial<PullRequestRow> = {};
    const chain: InsertChain = {
      insert: (): InsertChain => chain,
      values: (): InsertChain => chain,
      onConflictDoUpdate: async ({ set }): Promise<void> => {
        updated = set;
      },
    };

    model = new TicketsModel(chain as unknown as Postgres);
    model['listHeldElsewhere'] = async (): Promise<PullRequestRow[]> => [];

    const { repository, number, url }: PullRequestRow = buildPullRequest();

    await model.upsertPullRequests(randomUUID(), randomUUID(), [{ repository, number, url }]);

    expect(updated).toMatchObject({ conflicts_with: null, merge_error: null });
  });

  it.each<{
    name: string;
    row: Partial<PullRequestRow>;
    expected: Partial<Types.TicketPullRequest>;
  }>([
    {
      name: 'the base branch it conflicts with',
      row: { conflicts_with: 'main' },
      expected: { conflicts_with: 'main' },
    },
    { name: 'no conflict when it has none', row: {}, expected: {} },
  ])('should answer $name', function ({ row, expected }) {
    const pull: PullRequestRow = buildPullRequest(row);
    const { repository, number, url }: PullRequestRow = pull;
    const answered: Types.TicketPullRequest = model['toTicketPullRequest'](pull);

    expect(answered).toEqual({
      repository,
      number,
      url,
      checks: { status: 'passed', failed: [] },
      ...expected,
    });
  });
});

describe('When the model lists the gates of a ticket', function () {
  // NOTE: the calls listGates makes on the database, each answering the chain
  interface Chain {
    select: () => Chain;
    from: () => Chain;
    where: (condition: SQL) => Chain;
    orderBy: () => Promise<never[]>;
  }

  const dialect: PgDialect = new PgDialect();
  let ticketId: string;
  let where: SQL;
  let model: TicketsModel;

  // NOTE: a query chain that keeps the WHERE it is given and answers no rows
  function capture(): Postgres {
    const chain: Chain = {
      select: (): Chain => chain,
      from: (): Chain => chain,
      where: (condition: SQL): Chain => {
        where = condition;

        return chain;
      },
      orderBy: async (): Promise<never[]> => [],
    };

    return chain as unknown as Postgres;
  }

  beforeEach(function () {
    ticketId = randomUUID();
    model = new TicketsModel(capture());
  });

  it.each<{ name: string; status?: Types.GateStatus; expected: string[] }>([
    { name: 'of one status', status: 'approved', expected: ['code_review', 'approved'] },
    { name: 'of every status when none is named', expected: ['code_review'] },
  ])('should look for those $name', async function ({ status, expected }) {
    await model.listGates(ticketId, 'code_review', status);

    const { params }: Query = dialect.sqlToQuery(where);

    expect(params).toEqual([ticketId, ...expected]);
  });
});
