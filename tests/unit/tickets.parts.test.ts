import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { McpServersService } from '../../src/servers/mcp-servers/mcp-servers.service';
import { McpServersModel } from '../../src/servers/mcp-servers/mcp-servers.model';
import { PartsProblem, PartsRule } from '../../src/servers/tickets/tickets.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { buildReportedParts, buildReportedPart } from '../utils/builders';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { buildGitHubApps, buildPipeline } from '../utils/builders';
import { buildModelsService } from '../utils/models';
import { vi } from 'vitest';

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
    rule: PartsRule;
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

  function find(result: Record<string, unknown>, repositories: string[]): PartsProblem | undefined {
    const problem: PartsProblem | undefined = service['checkParts'](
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
    const problem: PartsProblem | undefined = find({ parts }, repositories);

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
      parts: [partOf(repeated(FORGE)), partOf(repeated(UI))],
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
    const problem: PartsProblem | undefined = find({ parts }, repositories);

    expect(problem).toBeUndefined();
  });

  it('should check nothing for a plan without parts', function () {
    const problem: PartsProblem | undefined = find({}, [FORGE]);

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
      const problem: PartsProblem | undefined = find({ parts }, repositories);

      expect(problem).toEqual({ rule, ...(part && { part }), detail });
    },
  );
});
