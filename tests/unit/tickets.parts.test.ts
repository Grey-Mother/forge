import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { buildReportedParts, buildReportedPart, buildPartRow } from '../utils/builders';
import { McpServersService } from '../../src/servers/mcp-servers/mcp-servers.service';
import { McpServersModel } from '../../src/servers/mcp-servers/mcp-servers.model';
import { buildGitHubApps, buildPipeline, buildTicket } from '../utils/builders';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import * as Types from '../../src/servers/tickets/tickets.types';
import { buildModelsService } from '../utils/models';
import { randomUUID } from 'crypto';
import { Mock, vi } from 'vitest';
import { Context } from 'koa';

// NOTE: env.ts hard-exits when a var is missing (no .env in CI)
vi.mock('../../src/helpers/env', () => ({ env: { LOG_LEVEL: 'silent' } }));

describe('When a plan run reports parts', function () {
  const FORGE: string = 'Grey-Mother/forge';
  const UI: string = 'Grey-Mother/forge-ui';
  const AGENT: string = 'Grey-Mother/agent';

  interface PlanCase {
    name: string;
    parts: unknown;
    repositories?: string[];
  }

  interface BadPlan extends PlanCase {
    rule: Types.PartsRule;
    part?: number;
  }

  const service: TicketsService = new TicketsService(
    {} as TicketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    buildGitHubApps(),
    buildPipeline(),
    {} as BudgetService,
    new AiCredentialsService({} as AiCredentialsModel),
    new McpServersService({} as McpServersModel),
    buildModelsService(buildPipeline()),
  );

  function find(
    result: Record<string, unknown>,
    repositories: string[],
  ): Types.PartsProblem | undefined {
    const problem: Types.PartsProblem | undefined = service['checkParts'](
      { status: 'succeeded', output: { result } },
      repositories,
    );

    return problem;
  }

  // NOTE: two parts of one repository, the second with these fields
  function secondWith(overrides: Record<string, unknown>): Record<string, unknown>[] {
    const parts: Record<string, unknown>[] = [
      buildReportedPart(),
      buildReportedPart({ waits_for: [1], ...overrides }),
    ];

    return parts;
  }

  // NOTE: a part of these repositories that waits for these parts
  function partOf(repositories: string[], waits_for: number[] = []): Record<string, unknown> {
    const part: Record<string, unknown> = buildReportedPart({ repositories, waits_for });

    return part;
  }

  function repeated(repository: string): string[] {
    const names: string[] = Array.from({ length: 200_000 }, () => repository);

    return names;
  }

  const manyForge: string[] = repeated(FORGE);
  const manyUi: string[] = repeated(UI);

  it.each<BadPlan>([
    { name: 'null', parts: null, rule: 'count' },
    { name: 'a text', parts: 'two parts', rule: 'count' },
    { name: 'no part', parts: [], rule: 'count' },
    { name: '1 part', parts: buildReportedParts(1), rule: 'count' },
    { name: '7 parts', parts: buildReportedParts(7), rule: 'count' },
    { name: 'a part that is null', parts: [buildReportedPart(), null], rule: 'shape', part: 2 },
    { name: 'an empty title', parts: secondWith({ title: '' }), rule: 'shape', part: 2 },
    {
      name: 'a title of 301 characters',
      parts: secondWith({ title: 'x'.repeat(301) }),
      rule: 'shape',
      part: 2,
    },
    {
      name: 'no description',
      parts: secondWith({ description: undefined }),
      rule: 'shape',
      part: 2,
    },
    {
      name: 'an empty description',
      parts: secondWith({ description: '' }),
      rule: 'shape',
      part: 2,
    },
    { name: 'no done item', parts: secondWith({ done: [] }), rule: 'shape', part: 2 },
    { name: 'an empty done item alone', parts: secondWith({ done: [''] }), rule: 'shape', part: 2 },
    { name: 'no repository', parts: secondWith({ repositories: [] }), rule: 'shape', part: 2 },
    {
      name: 'an empty repository name alone',
      parts: secondWith({ repositories: [''] }),
      rule: 'shape',
      part: 2,
    },
    {
      name: 'an empty repository name before one outside the plan',
      parts: secondWith({ repositories: ['', 'other/repo'] }),
      rule: 'shape',
      part: 2,
    },
    {
      name: 'a waits_for that is no list',
      parts: secondWith({ waits_for: 1 }),
      rule: 'shape',
      part: 2,
    },
    {
      name: 'a start_by_hand that is a text',
      parts: secondWith({ start_by_hand: 'yes' }),
      rule: 'shape',
      part: 2,
    },
    {
      name: 'a repository outside the plan',
      parts: secondWith({ repositories: [UI] }),
      rule: 'repository_outside_plan',
      part: 2,
    },
    {
      name: 'no repositories of the plan',
      parts: buildReportedParts(2),
      repositories: [],
      rule: 'repository_outside_plan',
      part: 1,
    },
    {
      name: 'a repository outside the plan after one of the plan',
      parts: secondWith({ repositories: [FORGE, 'other/repo'] }),
      rule: 'repository_outside_plan',
      part: 2,
    },
    {
      name: 'an empty repository name in the plan, which no part can have',
      parts: buildReportedParts(2),
      repositories: ['', FORGE],
      rule: 'repository_unused',
    },
    {
      name: 'a repository of the plan in no part',
      parts: buildReportedParts(2),
      repositories: [FORGE, UI],
      rule: 'repository_unused',
    },
    {
      name: 'a wait for itself',
      parts: secondWith({ waits_for: [2] }),
      rule: 'waits_for',
      part: 2,
    },
    {
      name: 'a wait for a later part',
      parts: [partOf([FORGE], [2]), partOf([FORGE], [1])],
      rule: 'waits_for',
      part: 1,
    },
    { name: 'a wait for 0', parts: secondWith({ waits_for: [0] }), rule: 'waits_for', part: 2 },
    { name: 'a wait for 1.5', parts: secondWith({ waits_for: [1.5] }), rule: 'waits_for', part: 2 },
    {
      name: 'a wait for one part twice',
      parts: secondWith({ waits_for: [1, 1] }),
      rule: 'waits_for',
      part: 2,
    },
    {
      name: 'two parts of one repository that do not wait',
      parts: secondWith({ waits_for: [] }),
      rule: 'unordered_repository',
      part: 2,
    },
    {
      name: 'two parts of one repository that differ in letter case',
      parts: secondWith({ waits_for: [], repositories: [FORGE.toUpperCase()] }),
      rule: 'unordered_repository',
      part: 2,
    },
    {
      name: 'two parts of one repository that both wait for a third',
      parts: [partOf([UI]), partOf([FORGE], [1]), partOf([FORGE], [1])],
      repositories: [FORGE, UI],
      rule: 'unordered_repository',
      part: 3,
    },
  ])('should refuse $name', function ({ parts, repositories = [FORGE], rule, part }) {
    const problem: Types.PartsProblem | undefined = find({ parts }, repositories);

    expect(problem).toEqual({ rule, ...(part && { part }), detail: expect.any(String) });
  });

  it.each<PlanCase>([
    { name: '2 parts', parts: buildReportedParts(2) },
    { name: '6 parts', parts: buildReportedParts(6) },
    { name: 'a title of 300 characters', parts: secondWith({ title: 'x'.repeat(300) }) },
    { name: 'fields forge does not know', parts: secondWith({ size: 'small' }) },
    {
      name: 'the optional fields left out',
      parts: [buildReportedPart(), buildReportedPart({ repositories: [UI] })],
      repositories: [FORGE, UI],
    },
    {
      name: 'repositories in other letters than the plan names them',
      parts: secondWith({ repositories: [FORGE.toUpperCase()] }),
    },
    {
      name: 'a repository named twice in one part, in other letters',
      parts: secondWith({ repositories: [FORGE, FORGE.toUpperCase()] }),
    },
    {
      // NOTE: compared name by name this takes minutes, far past the time a test may take
      name: 'two parts that each repeat their repository 200,000 times',
      parts: [partOf(manyForge), partOf(manyUi)],
      repositories: [FORGE, UI],
    },
    {
      name: 'two parts of one repository ordered through a third',
      parts: [partOf([FORGE]), partOf([UI], [1]), partOf([FORGE], [2])],
      repositories: [FORGE, UI],
    },
    {
      name: 'parts of different repositories that do not wait',
      parts: [partOf([FORGE]), partOf([UI]), partOf([AGENT])],
      repositories: [FORGE, UI, AGENT],
    },
  ])('should take $name', function ({ parts, repositories = [FORGE] }) {
    const problem: Types.PartsProblem | undefined = find({ parts }, repositories);

    expect(problem).toBeUndefined();
  });

  it('should check nothing for a plan without parts', function () {
    const problem: Types.PartsProblem | undefined = find({}, [FORGE]);

    expect(problem).toBeUndefined();
  });

  it.each<BadPlan & { detail: string }>([
    {
      name: 'a repository outside the plan',
      parts: secondWith({ repositories: [UI] }),
      rule: 'repository_outside_plan',
      part: 2,
      detail: 'names a repository that is not in the plan',
    },
    {
      name: 'a repository of the plan in no part',
      parts: buildReportedParts(2),
      repositories: [FORGE, UI],
      rule: 'repository_unused',
      detail: 'a repository of the plan is in no part',
    },
    {
      name: 'two parts of one repository that do not wait',
      parts: secondWith({ waits_for: [] }),
      rule: 'unordered_repository',
      part: 2,
      detail: 'shares a repository with part 1 and does not wait for it',
    },
  ])(
    'should tell of $name in a fixed text, without what the agent wrote',
    function ({ parts, repositories = [FORGE], rule, part, detail }) {
      const problem: Types.PartsProblem | undefined = find({ parts }, repositories);

      expect(problem).toEqual({ rule, ...(part && { part }), detail });
    },
  );
});

describe('When the service shows an epic', function () {
  const listParts: Mock = vi.fn();
  const list: Mock = vi.fn();
  const service: TicketsService = new TicketsService(
    { list, listParts } as unknown as TicketsModel,
    {} as ArtifactsModel,
    {} as KafkaProducer,
    buildGitHubApps(),
    buildPipeline(),
    {} as BudgetService,
    new AiCredentialsService({} as AiCredentialsModel),
    new McpServersService({} as McpServersModel),
    buildModelsService(buildPipeline()),
  );

  let epic: Types.Ticket;

  // NOTE: the ticket as GET /v1/tickets/:id answers it, with these tasks
  async function read(rows: Types.PartRow[]): Promise<Types.Ticket> {
    const ctx: Context = { state: { ticket: epic } } as Context;

    listParts.mockResolvedValue(rows);

    const ticket: Types.Ticket = await service.getTicket(ctx);

    return ticket;
  }

  async function listed(
    tickets: Types.TicketSummary[],
    rows: Types.PartRow[],
  ): Promise<Types.TicketSummary[]> {
    const ctx: Context = { state: { pagination: { page: 1, limit: 25 } } } as Context;

    list.mockResolvedValue({ data: tickets, total: tickets.length });
    listParts.mockResolvedValue(rows);

    const { data }: Types.TicketList = await service.listTickets(ctx, {});

    return data;
  }

  beforeEach(function () {
    vi.resetAllMocks();

    epic = buildTicket({ cost_usd: 0.4 });
  });

  it('should leave a ticket without tasks as it is, in the list and the ticket', async function () {
    const ticket: Types.Ticket = await read([]);
    const summaries: Types.TicketSummary[] = await listed([epic], []);

    expect(ticket).toEqual(epic);
    expect(summaries).toEqual([epic]);
  });

  it.each<{ name: string; count: number }>([
    { name: 'one epic', count: 1 },
    { name: 'five epics', count: 5 },
  ])(
    'should read the tasks of a page with $name in one query, each with its own',
    async function ({ count }) {
      const epics: Types.Ticket[] = Array.from({ length: count }, () => buildTicket());
      const ids: string[] = epics.map(({ id }) => id);
      const rows: Types.PartRow[] = ids.map((id) => buildPartRow(id));
      const page: Types.TicketSummary[] = await listed(epics, rows);
      const totals: (number | undefined)[] = page.map((ticket) => ticket.parts_progress?.total);
      const expected: number[] = ids.map(() => 1);

      expect(totals).toEqual(expected);
      expect(listParts).toHaveBeenCalledExactlyOnceWith(ids);
    },
  );

  it('should count the tasks of an epic and add their cost to its own, the same in the list and the ticket', async function () {
    const rows: Types.PartRow[] = [
      buildPartRow(epic.id, {
        status: 'done',
        station: 'deploy',
        cost_usd: 0.1,
        parts_paused: true,
      }),
      buildPartRow(epic.id, { status: 'cancelled', cost_usd: 0.2 }),
      buildPartRow(epic.id, { status: 'in_progress', station: 'build' }),
      buildPartRow(epic.id, { status: 'failed', station: 'build' }),
    ];

    const otherId: string = randomUUID();
    const other: Types.PartRow = buildPartRow(otherId, { status: 'failed', cost_usd: 5 });
    const ticket: Types.Ticket = await read(rows);
    const [summary]: Types.TicketSummary[] = await listed([epic], [...rows, other]);
    const expected: Types.EpicFields = {
      parts_paused: true,
      parts_progress: {
        total: 4,
        done: 1,
        cancelled: 1,
        running: 1,
        needs_person: 1,
        cost_usd: 0.7,
      },
    };

    expect(summary).toEqual({ ...epic, ...expected });
    expect(ticket).toEqual({ ...epic, ...expected, parts: expect.any(Array) });
  });

  it('should round the sum of the costs, as a sum of floats drifts', async function () {
    epic = buildTicket({ cost_usd: 0 });

    const rows: Types.PartRow[] = [
      buildPartRow(epic.id, { cost_usd: 0.1 }),
      buildPartRow(epic.id, { cost_usd: 0.2 }),
    ];

    const { parts_progress }: Types.Ticket = await read(rows);

    expect(parts_progress?.cost_usd).toBe(0.3);
  });

  it('should show a task with what it waits for by number, without the tickets outside the epic', async function () {
    const waits: Types.PartRow['waits'] = [
      { status: 'done', part_number: 3 },
      { status: 'done', part_number: null },
      { status: 'done', part_number: 1 },
    ];

    const row: Types.PartRow = buildPartRow(epic.id, { number: 4, waits });
    const { parts }: Types.Ticket = await read([row]);

    expect(parts).toEqual([
      {
        number: 4,
        id: row.id,
        key: row.key,
        title: row.title,
        status: 'ready',
        station: 'intake',
        repositories: row.repositories,
        waits_for: [1, 3],
        start_by_hand: false,
        needs_person: false,
      },
    ]);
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
    'should say $expected for needs_person of a task that is $name, and count it alike',
    async function ({ part, expected }) {
      const row: Types.PartRow = buildPartRow(epic.id, part);
      const { parts, parts_progress }: Types.Ticket = await read([row]);
      const count: number = Number(expected);

      expect(parts).toMatchObject([{ needs_person: expected }]);
      expect(parts_progress).toMatchObject({ needs_person: count });
    },
  );
});
