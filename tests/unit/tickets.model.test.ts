import {
  TicketPullRequest,
  TicketColumns,
  TicketFields,
  LinkedTicket,
  GateStatus,
  RunColumns,
  RunSummary,
  LinkRow,
  Run,
} from '../../src/servers/tickets/tickets.types';
import { PullRequestRow, GateRow } from '../../src/integrations/postgres/postgres.types';
import { PullRequestKey, Gate } from '../../src/servers/tickets/tickets.types';
import { buildLinkedTicket, buildPullRequest } from '../utils/builders';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Postgres } from '../../src/integrations/postgres';
import { Runs } from '../../src/helpers/constants';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Query, SQL } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { vi } from 'vitest';

// NOTE: env.ts hard-exits when a var is missing (no .env in CI)
vi.mock('../../src/helpers/env', () => ({
  env: { TICKET_KEY_PREFIX: 'GM', GITHUB_ORG: 'Grey-Mother' },
}));

describe('When the model maps a row to a ticket', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);

  function toFields(organization: string | null): TicketFields {
    const now: number = Date.now();
    const row: TicketColumns = {
      id: randomUUID(),
      key: 'GM-123',
      title: 'Remove the legacy checkout flag',
      description: 'The flag has been fully rolled out since March.',
      type: 'chore',
      status: 'ready',
      origin: 'api',
      risk_level: null,
      risk_reason: null,
      organization,
      repositories: [],
      tags: [],
      priority: null,
      dod: [],
      project_id: null,
      pipeline_id: randomUUID(),
      user_id: 'maya@example.com',
      station: 'intake',
      auto_approve: false,
      rank: -now,
      cost_cap_usd: null,
      checks_rounds: 0,
      created: now,
      modified: now,
      pipeline_config: 'a'.repeat(64),
      pipeline_version: 1,
    };

    const fields: TicketFields = model['toFields']({ ticket: row, gate: null });

    return fields;
  }

  it('should answer the organization the row holds', function () {
    expect(toFields('second-org').organization).toBe('second-org');
  });

  it('should answer GITHUB_ORG, in lower case, for a row an older pod saved without one', function () {
    expect(toFields(null).organization).toBe('grey-mother');
  });
});

describe('When the model maps the links of a ticket', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);

  function rowOf(ticket_id: string, key: string): LinkRow {
    const row: LinkRow = { ticket_id, linked: buildLinkedTicket({ key }) };

    return row;
  }

  it('should answer its own links alone, by the number in the key', function () {
    const ticketId: string = randomUUID();
    const [tenth, other, ninth]: LinkRow[] = [
      rowOf(ticketId, 'GM-10'),
      rowOf(randomUUID(), 'GM-1'),
      rowOf(ticketId, 'GM-9'),
    ];

    const linked: LinkedTicket[] = model['linkedOf'](ticketId, [tenth, other, ninth]);

    expect(linked).toEqual([ninth.linked, tenth.linked]);
  });
});

describe('When the model maps a run to its summary', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);
  let row: RunColumns;

  function toRecord(columns: RunColumns): RunSummary {
    const record: RunSummary = model['toRunSummary'](columns);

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
    const { id, station, status, attempt, created }: RunColumns = row;
    const record: RunSummary = toRecord({ ...row, cost_usd });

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
    const { created }: RunColumns = row;
    const record: RunSummary = toRecord({ ...row, started: created + 1, finished: created + 2 });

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
  let row: RunColumns;

  function toRun(columns: RunColumns): Run {
    const run: Run = model['toRun'](columns);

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
    const run: Run = toRun(row);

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

  it.each<{ name: string; row: Partial<PullRequestRow>; expected: Partial<TicketPullRequest> }>([
    {
      name: 'the base branch it conflicts with',
      row: { conflicts_with: 'main' },
      expected: { conflicts_with: 'main' },
    },
    { name: 'no conflict when it has none', row: {}, expected: {} },
  ])('should answer $name', function ({ row, expected }) {
    const pull: PullRequestRow = buildPullRequest(row);
    const { repository, number, url }: PullRequestRow = pull;
    const answered: TicketPullRequest = model['toTicketPullRequest'](pull);

    expect(answered).toEqual({
      repository,
      number,
      url,
      checks: { status: 'passed', failed: [] },
      ...expected,
    });
  });
});

describe('When the model answers a gate', function () {
  const model: TicketsModel = new TicketsModel({} as Postgres);
  const pull_requests: PullRequestKey[] = [{ repository: 'grey-mother/forge', number: 87 }];

  it.each<{ name: string; saved: PullRequestKey[] | null; expected: Partial<Gate> }>([
    {
      name: 'the pull requests it was approved for',
      saved: pull_requests,
      expected: { pull_requests },
    },
    { name: 'none when none were saved', saved: null, expected: {} },
  ])('should answer $name', function ({ saved, expected }) {
    const now: number = Date.now();
    const time: string = new Date(now).toISOString();
    const named: Pick<GateRow, 'id' | 'ticket_id' | 'kind' | 'status'> = {
      id: randomUUID(),
      ticket_id: randomUUID(),
      kind: 'code_review',
      status: 'approved',
    };

    const gate: Gate = model['toGate']({
      ...named,
      decided_by: 'octocat',
      decided: now,
      comment: null,
      pull_requests: saved,
      created: now,
      modified: now,
    });

    expect(gate).toStrictEqual({
      ...named,
      decided_by: 'octocat',
      decided: time,
      ...expected,
      created: time,
      modified: time,
    });
  });
});

describe('When the model drops the commits approved on GitHub', function () {
  const dialect: PgDialect = new PgDialect();
  const ticketId: string = randomUUID();
  const pullRequestId: string = randomUUID();
  let where: SQL;

  // NOTE: an update that keeps the WHERE it is given
  function capture(): Postgres {
    const chain: Record<'update' | 'set' | 'where', (value: SQL) => unknown> = {
      update: () => chain,
      set: () => chain,
      where: async (condition: SQL): Promise<void> => {
        where = condition;
      },
    };

    return chain as unknown as Postgres;
  }

  it.each<{ name: string; ids?: string[]; expected: string[] }>([
    { name: 'of every pull request', expected: [ticketId] },
    { name: 'of only those given', ids: [pullRequestId], expected: [ticketId, pullRequestId] },
  ])('should drop those $name', async function ({ ids, expected }) {
    await new TicketsModel(capture()).clearApproved(ticketId, ids);

    const { params }: Query = dialect.sqlToQuery(where);

    expect(params).toEqual(expected);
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

  it.each<{ name: string; status?: GateStatus; expected: string[] }>([
    { name: 'of one status', status: 'approved', expected: ['code_review', 'approved'] },
    { name: 'of every status when none is named', expected: ['code_review'] },
  ])('should look for those $name', async function ({ status, expected }) {
    await model.listGates(ticketId, 'code_review', status);

    const { params }: Query = dialect.sqlToQuery(where);

    expect(params).toEqual([ticketId, ...expected]);
  });
});
