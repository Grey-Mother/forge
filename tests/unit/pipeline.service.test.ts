import {
  pipelineFileSchema,
  PipelineStation,
  PipelineAgent,
  PipelineCheck,
  PipelineSkill,
  PipelineFile,
  PipelineTask,
  StationKey,
  Pipeline,
} from '../../src/servers/pipeline/pipeline.types';
import { RISK_LEVELS, RiskLevel } from '../../src/servers/tickets/tickets.types';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { mkdtemp, readFile, writeFile, rm } from 'fs/promises';
import { Pipelines } from '../../src/helpers/constants';
import { createHash, randomUUID } from 'crypto';
import { dump, load } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';

describe('When loading the pipeline file', function () {
  // NOTE: a row of an invalid file: the valid file with one thing wrong, as a new object
  interface InvalidRow {
    name: string;
    file: (valid: PipelineFile) => unknown;
    problem: string;
  }

  let folder: string;
  let pipelineService: PipelineService;
  let valid: PipelineFile;

  // NOTE: the smallest valid file: one agent per station, one skill, the two gates
  function validFile(): PipelineFile {
    const file: PipelineFile = {
      version: 1,
      defaults: { max_attempts: 2, max_rounds: 2 },
      briefs: {
        work: 'Work.',
        rework: 'Rework.',
        check: 'Check.',
        advise: 'Advise.',
        station: '# {station}\n\n{worker}\n\n{checks}\n\n{advisors}\n\n{skills}',
      },
      tasks: {
        plan: { task: 'Plan {title}.', changes: 'Asked:\n{comments}' },
        build: { task: 'Build {title}.', changes: 'Fix:\n{comments}' },
        review: { task: 'Review {title}.' },
        deploy: { task: 'Promote {key}.' },
      },
      agents: {
        planner: { title: 'Plan agent', description: 'Plans', system_prompt: 'Plan it.' },
        builder: {
          title: 'Build agent',
          description: 'Builds',
          skills: ['team_standards'],
          system_prompt: '# Build\n\nBuild it.',
        },
        standards: {
          title: 'Standards checker',
          description: 'Checks',
          system_prompt: 'Check it.',
        },
        simplifier: { title: 'Simplifier', description: 'Simplifies', system_prompt: 'Cut it.' },
        cost_estimator: {
          title: 'Cost estimator',
          description: 'Prices',
          system_prompt: 'Price it.',
        },
        reviewer: { title: 'Review agent', description: 'Reviews', system_prompt: 'Review it.' },
        promoter: { title: 'Deploy agent', description: 'Deploys', system_prompt: 'Deploy it.' },
      },
      skills: {
        team_standards: {
          description: 'The rules',
          content: '## Team standards\n\n1. Be kind.',
        },
      },
      stations: {
        plan: { work: 'planner', advisors: ['cost_estimator'] },
        build: { work: 'builder', checks: ['simplifier', 'standards'] },
        review: { work: 'reviewer', max_rounds: 1 },
        deploy: { work: 'promoter' },
      },
      gates: {
        plan_approval: { title: 'Approve plan', after: 'plan' },
        code_review: { title: 'Check and merge', after: 'review' },
      },
      risks: {
        R0: { gates: [] },
        R1: { gates: ['code_review'] },
        R2: { gates: ['plan_approval', 'code_review'] },
        R3: { gates: ['plan_approval', 'code_review'] },
      },
    };

    return file;
  }

  // NOTE: the with* helpers answer a copy of the file with one part changed; undefined removes a field
  function withDefaults(valid: PipelineFile, change: object): unknown {
    const file: unknown = { ...valid, defaults: { ...valid.defaults, ...change } };

    return file;
  }

  function withAgent(valid: PipelineFile, name: string, change: object): unknown {
    const agents: object = { ...valid.agents, [name]: { ...valid.agents[name], ...change } };
    const file: unknown = { ...valid, agents };

    return file;
  }

  function withSkill(valid: PipelineFile, name: string, change: object): unknown {
    const skills: object = { ...valid.skills, [name]: { ...valid.skills[name], ...change } };
    const file: unknown = { ...valid, skills };

    return file;
  }

  function withStation(valid: PipelineFile, key: StationKey, change: object): unknown {
    const stations: object = { ...valid.stations, [key]: { ...valid.stations[key], ...change } };
    const file: unknown = { ...valid, stations };

    return file;
  }

  function withGate(valid: PipelineFile, name: string, change: object): unknown {
    const gates: object = { ...valid.gates, [name]: { ...valid.gates[name], ...change } };
    const file: unknown = { ...valid, gates };

    return file;
  }

  function withRisk(valid: PipelineFile, level: RiskLevel, change: object): unknown {
    const risks: object = { ...valid.risks, [level]: { ...valid.risks[level], ...change } };
    const file: unknown = { ...valid, risks };

    return file;
  }

  async function writeText(text: string): Promise<string> {
    const path: string = join(folder, `${randomUUID()}.yaml`);

    await writeFile(path, text);

    return path;
  }

  async function write(file: unknown): Promise<string> {
    const text: string = dump(file, { skipInvalid: true });
    const path: string = await writeText(text);

    return path;
  }

  function invalid(path: string, problems: string[]): Error {
    const lines: string[] = [
      `Invalid pipeline config '${path}':`,
      ...problems.map((problem) => `- ${problem}`),
    ];

    const message: string = lines.join('\n');
    const error: Error = new Error(message);

    return error;
  }

  function stationOf(pipeline: Pipeline, key: StationKey): PipelineStation {
    const [station]: PipelineStation[] = pipeline.stations.filter((item) => item.key === key);

    return station;
  }

  // NOTE: why js-yaml refuses the text, in its own words
  function yamlErrorOf(text: string): string {
    try {
      load(text);

      return '';
    } catch (err) {
      const message: string = err instanceof Error ? err.message : String(err);

      return message;
    }
  }

  beforeAll(async function () {
    folder = await mkdtemp(join(tmpdir(), 'forge-pipeline-'));
  });

  afterAll(async function () {
    await rm(folder, { recursive: true });
  });

  beforeEach(function () {
    pipelineService = new PipelineService();
    valid = validFile();
  });

  describe('When the file is valid', function () {
    it.each([
      {
        name: 'on deploy alone when forge has one',
        channel: 'deploys',
        slack: { channel: 'deploys' },
      },
      { name: 'nowhere when it is empty', channel: '', slack: undefined },
    ])('should show the Slack channel $name', async function ({ channel, slack }) {
      const { stations }: Pipeline = await new PipelineService(channel).load(await write(valid));

      expect(stations.map((station) => station.slack)).toEqual([
        undefined,
        undefined,
        undefined,
        slack,
      ]);
    });

    it('should resolve it: the stations in order, texts as one string, skills whole, gates as a list, the briefs and tasks as written', async function () {
      const path: string = await write(valid);
      const text: string = await readFile(path, 'utf8');
      const teamStandards: PipelineSkill = {
        name: 'team_standards',
        description: 'The rules',
        content: '## Team standards\n\n1. Be kind.',
      };

      const expected: Pipeline = {
        version: 1,
        defaults: { max_attempts: 2, max_rounds: 2 },
        briefs: {
          work: 'Work.',
          rework: 'Rework.',
          check: 'Check.',
          advise: 'Advise.',
          station: '# {station}\n\n{worker}\n\n{checks}\n\n{advisors}\n\n{skills}',
        },
        tasks: {
          plan: { task: 'Plan {title}.', changes: 'Asked:\n{comments}' },
          build: { task: 'Build {title}.', changes: 'Fix:\n{comments}' },
          review: { task: 'Review {title}.' },
          deploy: { task: 'Promote {key}.' },
        },
        stations: [
          {
            key: 'plan',
            max_rounds: 2,
            work: {
              name: 'planner',
              title: 'Plan agent',
              description: 'Plans',
              system_prompt: 'Plan it.',
              skills: [],
            },
            advisors: [
              {
                name: 'cost_estimator',
                title: 'Cost estimator',
                description: 'Prices',
                system_prompt: 'Price it.',
                skills: [],
                enabled: true,
              },
            ],
          },
          {
            key: 'build',
            max_rounds: 2,
            work: {
              name: 'builder',
              title: 'Build agent',
              description: 'Builds',
              system_prompt: '# Build\n\nBuild it.',
              skills: [teamStandards],
            },
            checks: [
              {
                name: 'simplifier',
                title: 'Simplifier',
                description: 'Simplifies',
                system_prompt: 'Cut it.',
                skills: [],
                enabled: true,
              },
              {
                name: 'standards',
                title: 'Standards checker',
                description: 'Checks',
                system_prompt: 'Check it.',
                skills: [],
                enabled: true,
              },
            ],
          },
          {
            key: 'review',
            max_rounds: 1,
            work: {
              name: 'reviewer',
              title: 'Review agent',
              description: 'Reviews',
              system_prompt: 'Review it.',
              skills: [],
            },
          },
          {
            key: 'deploy',
            max_rounds: 2,
            work: {
              name: 'promoter',
              title: 'Deploy agent',
              description: 'Deploys',
              system_prompt: 'Deploy it.',
              skills: [],
            },
          },
        ],
        gates: [
          { name: 'plan_approval', title: 'Approve plan', after: 'plan' },
          { name: 'code_review', title: 'Check and merge', after: 'review' },
        ],
        risks: {
          R0: { gates: [] },
          R1: { gates: ['code_review'] },
          R2: { gates: ['plan_approval', 'code_review'] },
          R3: { gates: ['plan_approval', 'code_review'] },
        },
        config: createHash('sha256').update(text).digest('hex'),
      };

      const pipeline: Pipeline = await pipelineService.load(path);

      expect(pipeline).toEqual(expected);
    });

    it('should keep every key the resolved pipeline had, and add only tasks and briefs.station', async function () {
      const path: string = await write(valid);

      const pipeline: Pipeline = await pipelineService.load(path);

      expect(Object.keys(pipeline)).toEqual([
        'version',
        'defaults',
        'briefs',
        'tasks',
        'stations',
        'gates',
        'risks',
        'config',
      ]);

      expect(Object.keys(pipeline.briefs)).toEqual([
        'work',
        'rework',
        'check',
        'advise',
        'station',
      ]);

      expect(pipeline.tasks).toEqual(valid.tasks);
    });

    it('should give the same config for the same file, and another for a changed one', async function () {
      const path: string = await write(valid);
      const changedFile: unknown = withAgent(valid, 'planner', { system_prompt: 'Plan it well.' });
      const changed: string = await write(changedFile);

      const first: Pipeline = await pipelineService.load(path);
      const second: Pipeline = await new PipelineService().load(path);
      const other: Pipeline = await new PipelineService().load(changed);

      expect(second.config).toEqual(first.config);
      expect(other.config).not.toEqual(first.config);
    });

    it('should keep an agent that is off in its place, with enabled false', async function () {
      const buildOff: unknown = withStation(valid, 'build', { off: ['simplifier'] });
      const planOff: unknown = withStation(valid, 'plan', { off: ['cost_estimator'] });
      const buildPath: string = await write(buildOff);
      const planPath: string = await write(planOff);

      const withBuildOff: Pipeline = await pipelineService.load(buildPath);
      const withPlanOff: Pipeline = await new PipelineService().load(planPath);
      const checks: PipelineCheck[] | undefined = stationOf(withBuildOff, 'build').checks;
      const advisors: PipelineCheck[] | undefined = stationOf(withPlanOff, 'plan').advisors;

      expect(checks?.map(({ name, enabled }) => ({ name, enabled }))).toEqual([
        { name: 'simplifier', enabled: false },
        { name: 'standards', enabled: true },
      ]);
      expect(advisors?.map(({ name, enabled }) => ({ name, enabled }))).toEqual([
        { name: 'cost_estimator', enabled: false },
      ]);
    });

    it("should take a station's max_rounds over the default", async function () {
      const file: PipelineFile = {
        ...valid,
        defaults: { ...valid.defaults, max_rounds: 4 },
        stations: { ...valid.stations, build: { ...valid.stations.build, max_rounds: 5 } },
      };

      const path: string = await write(file);

      const pipeline: Pipeline = await pipelineService.load(path);

      expect(pipeline.stations.map(({ key, max_rounds }) => ({ key, max_rounds }))).toEqual([
        { key: 'plan', max_rounds: 4 },
        { key: 'build', max_rounds: 5 },
        { key: 'review', max_rounds: 1 },
        { key: 'deploy', max_rounds: 4 },
      ]);
    });

    it("should give an agent its own model, or the default's, and none when neither is set", async function () {
      const withDefault: string = await write({
        ...valid,
        defaults: { ...valid.defaults, model: 'claude-sonnet-5-5' },
        agents: {
          ...valid.agents,
          standards: { ...valid.agents.standards, model: 'claude-haiku-5-5' },
        },
      });

      const ownModel: string = 'anthropic/claude-haiku-5-5@20261001';
      const bareFile: unknown = withAgent(valid, 'standards', { model: ownModel });
      const withoutDefault: string = await write(bareFile);

      const defaulted: Pipeline = await pipelineService.load(withDefault);
      const bare: Pipeline = await new PipelineService().load(withoutDefault);

      expect(stationOf(defaulted, 'build').work.model).toEqual('claude-sonnet-5-5');
      expect(stationOf(defaulted, 'build').checks?.map(({ model }) => model)).toEqual([
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
      ]);
      expect(stationOf(bare, 'build').work).not.toHaveProperty('model');
      expect(stationOf(bare, 'build').checks?.map(({ model }) => model)).toEqual([
        undefined,
        'anthropic/claude-haiku-5-5@20261001',
      ]);
    });

    it.each([
      {
        name: 'in the agent',
        own: 'low',
        fallback: undefined,
        expected: { effort: 'low', effort_from: 'agent' },
      },
      {
        name: 'in defaults',
        own: undefined,
        fallback: 'high',
        expected: { effort: 'high', effort_from: 'default' },
      },
      {
        name: 'in both',
        own: 'low',
        fallback: 'high',
        expected: { effort: 'low', effort_from: 'agent' },
      },
      { name: 'in neither', own: undefined, fallback: undefined, expected: {} },
    ])('should resolve an effort set $name', async function ({ own, fallback, expected }) {
      const file: unknown = {
        ...valid,
        defaults: { ...valid.defaults, ...(fallback && { effort: fallback }) },
        agents: {
          ...valid.agents,
          planner: { ...valid.agents.planner, ...(own && { effort: own }) },
        },
      };

      const path: string = await write(file);
      const pipeline: Pipeline = await pipelineService.load(path);

      expect(stationOf(pipeline, 'plan').work).toStrictEqual({
        name: 'planner',
        title: 'Plan agent',
        description: 'Plans',
        ...expected,
        system_prompt: 'Plan it.',
        skills: [],
      });
    });

    it("should say whether an agent's model is its own or the default", async function () {
      const file: unknown = {
        ...valid,
        defaults: { ...valid.defaults, model: 'claude-sonnet-5-5' },
        agents: {
          ...valid.agents,
          standards: { ...valid.agents.standards, model: 'claude-haiku-5-5' },
        },
      };

      const path: string = await write(file);
      const pipeline: Pipeline = await pipelineService.load(path);
      const { work, checks = [] }: PipelineStation = stationOf(pipeline, 'build');

      expect([work, ...checks].map(({ name, model_from }) => ({ name, model_from }))).toEqual([
        { name: 'builder', model_from: 'default' },
        { name: 'simplifier', model_from: 'default' },
        { name: 'standards', model_from: 'agent' },
      ]);
    });

    it('should accept a skill of exactly 64 KB', async function () {
      const content: string = 'x'.repeat(Pipelines.MAX_SKILL_BYTES);
      const file: unknown = withSkill(valid, 'team_standards', { content });
      const path: string = await write(file);

      await expect(pipelineService.load(path)).resolves.toMatchObject({
        config: expect.any(String),
      });
    });

    it('should accept in each text every placeholder forge fills there', async function () {
      const run: string = '{station} {max_rounds} {check_count}';
      const ticket: string =
        '{key} {title} {description} {dod} {tags} {type} {priority} {risk} {repositories}';

      const file: unknown = {
        ...valid,
        agents: { ...valid.agents, planner: { ...valid.agents.planner, system_prompt: run } },
        briefs: {
          work: run,
          rework: run,
          check: run,
          advise: run,
          station: `${run} {worker} {checks} {advisors} {skills}`,
        },
        tasks: {
          ...valid.tasks,
          plan: { task: ticket, changes: `${ticket} {comments}` },
          build: {
            task: ticket,
            ui_changes: '{comments}',
            conflicts: '{conflicts}',
            failed_checks: '{failed_checks}',
          },
        },
      };

      const path: string = await write(file);

      await expect(pipelineService.load(path)).resolves.toMatchObject({
        config: expect.any(String),
      });
    });
  });

  describe('When the file cannot be used', function () {
    it('should name a missing file as one problem', async function () {
      const path: string = join(folder, `${randomUUID()}.yaml`);
      const expected: Error = invalid(path, [
        `cannot be read: ENOENT: no such file or directory, open '${path}'`,
      ]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it('should name a file that is not YAML as one problem', async function () {
      const text: string = '{ "version": 1,';
      const path: string = await writeText(text);
      const reason: string = yamlErrorOf(text);
      const expected: Error = invalid(path, [`is not YAML: ${reason}`]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it('should name a file that is not an object as one problem', async function () {
      const path: string = await writeText('[]');
      const expected: Error = invalid(path, ['Invalid input: expected object, received array']);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it.each<InvalidRow>([
      {
        name: 'an unknown version',
        file: (valid) => ({ ...valid, version: 2 }),
        problem: 'version: Invalid input: expected 1',
      },
      {
        name: 'an unknown field at the top',
        file: (valid) => ({ ...valid, owners: [] }),
        problem: 'Unrecognized key: "owners"',
      },
      {
        name: 'an unknown field of an agent',
        file: (valid) => withAgent(valid, 'planner', { timeout: 60 }),
        problem: 'agents.planner: Unrecognized key: "timeout"',
      },
      {
        name: 'an unknown field of a station',
        file: (valid) => withStation(valid, 'build', { role: 'x' }),
        problem: 'stations.build: Unrecognized key: "role"',
      },
      {
        name: 'a missing station key',
        file: (valid) => ({ ...valid, stations: { ...valid.stations, deploy: undefined } }),
        problem: 'stations.deploy: Invalid input: expected object, received undefined',
      },
      {
        name: 'an unknown station key',
        file: (valid) => ({
          ...valid,
          stations: { ...valid.stations, ship: { work: 'promoter' } },
        }),
        problem: 'stations: Unrecognized key: "ship"',
      },
      {
        name: 'a station without work',
        file: (valid) => withStation(valid, 'review', { work: undefined }),
        problem: 'stations.review.work: Invalid input: expected string, received undefined',
      },
      {
        name: 'an agent listed twice in one station',
        file: (valid) =>
          withStation(valid, 'build', { checks: ['simplifier', 'standards', 'simplifier'] }),
        problem: "stations.build: agent 'simplifier' is listed twice",
      },
      {
        name: 'the worker also listed as a check',
        file: (valid) => withStation(valid, 'build', { checks: ['builder'] }),
        problem: "stations.build: agent 'builder' is listed twice",
      },
      {
        name: 'an agent listed as a check and as an advisor',
        file: (valid) => withStation(valid, 'build', { advisors: ['standards'] }),
        problem: "stations.build: agent 'standards' is listed twice",
      },
      {
        name: "a name in off that is not one of the station's checks or advisors",
        file: (valid) => withStation(valid, 'build', { off: ['cost_estimator'] }),
        problem: "stations.build.off: 'cost_estimator' is not one of its checks or advisors",
      },
      {
        name: 'the worker in off',
        file: (valid) => withStation(valid, 'build', { off: ['builder'] }),
        problem: "stations.build.off: 'builder' is not one of its checks or advisors",
      },
      {
        name: 'a station whose worker is not defined',
        file: (valid) => withStation(valid, 'deploy', { work: 'shipper' }),
        problem: "stations.deploy: agent 'shipper' is not defined",
      },
      {
        name: 'a station with a check that is not defined',
        file: (valid) => withStation(valid, 'build', { checks: ['ghost'] }),
        problem: "stations.build: agent 'ghost' is not defined",
      },
      {
        name: 'an agent without a title',
        file: (valid) => withAgent(valid, 'planner', { title: undefined }),
        problem: 'agents.planner.title: Invalid input: expected string, received undefined',
      },
      {
        name: 'an agent with an empty title',
        file: (valid) => withAgent(valid, 'planner', { title: '' }),
        problem: 'agents.planner.title: Too small: expected string to have >=1 characters',
      },
      {
        name: 'a gate without a title',
        file: (valid) => withGate(valid, 'code_review', { title: undefined }),
        problem: 'gates.code_review.title: Invalid input: expected string, received undefined',
      },
      {
        name: 'an agent listing a skill that is not defined',
        file: (valid) => withAgent(valid, 'reviewer', { skills: ['review_threads'] }),
        problem: "agents.reviewer.skills: skill 'review_threads' is not defined",
      },
      {
        name: 'a missing brief',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, advise: undefined } }),
        problem: 'briefs.advise: Invalid input: expected string, received undefined',
      },
      {
        name: 'no rework brief',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, rework: undefined } }),
        problem: 'briefs.rework: Invalid input: expected string, received undefined',
      },
      {
        name: 'an unknown brief',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, review: 'Review.' } }),
        problem: 'briefs: Unrecognized key: "review"',
      },
      {
        name: 'an empty brief',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, check: '  ' } }),
        problem: 'briefs.check: is empty',
      },
      {
        name: 'a brief with a placeholder forge does not fill',
        file: (valid) => ({
          ...valid,
          briefs: { ...valid.briefs, work: 'Write to {report_file} at {station}, {report_file}.' },
        }),
        problem: "briefs.work: placeholder '{report_file}' is not one forge fills here",
      },
      {
        name: 'a brief with a placeholder forge does not fill, next to JSON in the text',
        file: (valid) => ({
          ...valid,
          briefs: {
            ...valid.briefs,
            check: 'Return {"verdict": "pass"} for {check_count} or {round}.',
          },
        }),
        problem: "briefs.check: placeholder '{round}' is not one forge fills here",
      },
      {
        name: 'a brief with a placeholder in camelCase',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, rework: 'Read {reportFile}.' } }),
        problem: "briefs.rework: placeholder '{reportFile}' is not one forge fills here",
      },
      {
        name: 'a brief with a placeholder with a digit',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, advise: 'In round {round2}.' } }),
        problem: "briefs.advise: placeholder '{round2}' is not one forge fills here",
      },
      {
        name: 'no briefs',
        file: (valid) => ({ ...valid, briefs: undefined }),
        problem: 'briefs: Invalid input: expected object, received undefined',
      },
      {
        name: 'an agent with an empty prompt',
        file: (valid) => withAgent(valid, 'planner', { system_prompt: '' }),
        problem: 'agents.planner.system_prompt: is empty',
      },
      {
        name: 'an agent whose prompt is only blank lines',
        file: (valid) => withAgent(valid, 'planner', { system_prompt: '\n  \n' }),
        problem: 'agents.planner.system_prompt: is empty',
      },
      {
        name: 'an agent whose prompt has a placeholder forge does not fill',
        file: (valid) =>
          withAgent(valid, 'planner', { system_prompt: 'Plan {station} into {plan_file}.' }),
        problem:
          "agents.planner.system_prompt: placeholder '{plan_file}' is not one forge fills here",
      },
      {
        name: 'an agent whose prompt has a placeholder of the ticket, which only a task takes',
        file: (valid) => withAgent(valid, 'planner', { system_prompt: 'Plan {title}.' }),
        problem: "agents.planner.system_prompt: placeholder '{title}' is not one forge fills here",
      },
      {
        name: 'an agent whose prompt has a block, which only the station brief takes',
        file: (valid) => withAgent(valid, 'planner', { system_prompt: 'Read {skills}.' }),
        problem: "agents.planner.system_prompt: placeholder '{skills}' is not one forge fills here",
      },
      {
        name: 'a brief with a placeholder of the ticket',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, work: 'Work on {key}.' } }),
        problem: "briefs.work: placeholder '{key}' is not one forge fills here",
      },
      {
        name: 'a brief with a block',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, check: 'Check {worker}.' } }),
        problem: "briefs.check: placeholder '{worker}' is not one forge fills here",
      },
      {
        name: 'no station brief',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, station: undefined } }),
        problem: 'briefs.station: Invalid input: expected string, received undefined',
      },
      {
        name: 'an empty station brief',
        file: (valid) => ({ ...valid, briefs: { ...valid.briefs, station: '' } }),
        problem: 'briefs.station: is empty',
      },
      {
        name: 'a station brief with a placeholder of the ticket',
        file: (valid) => ({
          ...valid,
          briefs: { ...valid.briefs, station: '{worker} works on {title}.' },
        }),
        problem: "briefs.station: placeholder '{title}' is not one forge fills here",
      },
      {
        name: 'a station brief with a placeholder forge does not fill',
        file: (valid) => ({
          ...valid,
          briefs: { ...valid.briefs, station: '{worker} {comments}' },
        }),
        problem: "briefs.station: placeholder '{comments}' is not one forge fills here",
      },
      {
        name: 'no tasks',
        file: (valid) => ({ ...valid, tasks: undefined }),
        problem: 'tasks: Invalid input: expected record, received undefined',
      },
      {
        name: 'a station without a task',
        file: (valid) => ({ ...valid, tasks: { ...valid.tasks, deploy: undefined } }),
        problem: 'tasks.deploy: Invalid input: expected object, received undefined',
      },
      {
        name: 'a task for a station forge does not have',
        file: (valid) => ({ ...valid, tasks: { ...valid.tasks, intake: { task: 'Take it in.' } } }),
        problem: 'tasks: Unrecognized key: "intake"',
      },
      {
        name: 'a task entry without its task',
        file: (valid) => ({ ...valid, tasks: { ...valid.tasks, review: { changes: 'Again.' } } }),
        problem: 'tasks.review.task: Invalid input: expected string, received undefined',
      },
      {
        name: 'a task entry with an unknown key',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, review: { task: 'Review.', fix: 'Fix.' } },
        }),
        problem: 'tasks.review: Unrecognized key: "fix"',
      },
      {
        name: 'an empty task',
        file: (valid) => ({ ...valid, tasks: { ...valid.tasks, deploy: { task: ' ' } } }),
        problem: 'tasks.deploy.task: is empty',
      },
      {
        name: 'empty changes',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, review: { task: 'Review.', changes: '' } },
        }),
        problem: 'tasks.review.changes: is empty',
      },
      {
        name: 'a task with the comments, which only its changes take',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, plan: { task: 'Plan {title}: {comments}' } },
        }),
        problem: "tasks.plan.task: placeholder '{comments}' is not one forge fills here",
      },
      {
        name: 'a task with a placeholder of the run',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, build: { task: 'Build at {station}.' } },
        }),
        problem: "tasks.build.task: placeholder '{station}' is not one forge fills here",
      },
      {
        name: 'a task with {plan_url}, since the plan is in the task as {plan}',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, build: { task: 'Follow {plan_url}.' } },
        }),
        problem: "tasks.build.task: placeholder '{plan_url}' is not one forge fills here",
      },
      {
        name: 'failed_checks with a placeholder of the task',
        file: (valid) => ({
          ...valid,
          tasks: {
            ...valid.tasks,
            build: { task: 'Build.', failed_checks: '{key} {failed_checks}' },
          },
        }),
        problem: "tasks.build.failed_checks: placeholder '{key}' is not one forge fills here",
      },
      {
        name: 'ui_changes with a placeholder of the task',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, build: { task: 'Build.', ui_changes: '{key} {comments}' } },
        }),
        problem: "tasks.build.ui_changes: placeholder '{key}' is not one forge fills here",
      },
      ...RISK_LEVELS.map((level): InvalidRow => ({
        name: `ui_check in ${level} without the ui_changes of the build task`,
        file: (valid) => ({
          ...valid,
          gates: { ...valid.gates, ui_check: { title: 'Check the UI', after: 'build' } },
          risks: { ...valid.risks, [level]: { gates: ['ui_check'] } },
        }),
        problem: 'tasks.build.ui_changes: is missing, and a risk lists the gate ui_check',
      })),
      {
        name: 'conflicts with a placeholder of the task',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, build: { task: 'Build.', conflicts: '{key} {conflicts}' } },
        }),
        problem: "tasks.build.conflicts: placeholder '{key}' is not one forge fills here",
      },
      {
        name: 'changes with a placeholder forge does not fill',
        file: (valid) => ({
          ...valid,
          tasks: { ...valid.tasks, build: { task: 'Build.', changes: '{comments} on {branch}' } },
        }),
        problem: "tasks.build.changes: placeholder '{branch}' is not one forge fills here",
      },
      {
        name: 'a prompt that is a list of lines, not one text',
        file: (valid) => withAgent(valid, 'planner', { system_prompt: ['Plan it.'] }),
        problem: 'agents.planner.system_prompt: Invalid input: expected string, received array',
      },
      {
        name: 'a skill with empty content',
        file: (valid) => withSkill(valid, 'team_standards', { content: '' }),
        problem: 'skills.team_standards.content: is empty',
      },
      {
        name: 'an agent name that is not snake_case',
        file: (valid) => withAgent(valid, 'Plan-Agent', valid.agents.planner),
        problem: 'agents.Plan-Agent: is not snake_case',
      },
      {
        name: 'a skill name that is not snake_case',
        file: (valid) => withSkill(valid, 'review-threads', valid.skills.team_standards),
        problem: 'skills.review-threads: is not snake_case',
      },
      {
        name: 'a gate name that is not snake_case',
        file: (valid) => withGate(valid, 'codeReview', valid.gates.code_review),
        problem: 'gates.codeReview: is not snake_case',
      },
      {
        name: 'a gate after an unknown station',
        file: (valid) => withGate(valid, 'code_review', { after: 'ship' }),
        problem:
          'gates.code_review.after: Invalid option: expected one of "plan"|"build"|"review"|"deploy"',
      },
      {
        name: 'a risk listing an unknown gate',
        file: (valid) => withRisk(valid, 'R1', { gates: ['deploy_approval'] }),
        problem: "risks.R1.gates: gate 'deploy_approval' is not defined",
      },
      {
        name: 'a risk skipping a station, as every ticket is planned',
        file: (valid) => withRisk(valid, 'R0', { skip: ['plan'] }),
        problem: 'risks.R0: Unrecognized key: "skip"',
      },
      {
        name: 'a missing risk level',
        file: (valid) => ({ ...valid, risks: { ...valid.risks, R3: undefined } }),
        problem: 'risks.R3: Invalid input: expected object, received undefined',
      },
      {
        name: 'an unknown risk level',
        file: (valid) => ({ ...valid, risks: { ...valid.risks, R4: { gates: [] } } }),
        problem: 'risks: Unrecognized key: "R4"',
      },
      {
        name: "an agent's model outside the model rule",
        file: (valid) => withAgent(valid, 'planner', { model: '-claude opus' }),
        problem: 'agents.planner.model: is not a model name',
      },
      {
        name: 'a default model outside the model rule',
        file: (valid) => withDefaults(valid, { model: '' }),
        problem: 'defaults.model: is not a model name',
      },
      {
        name: 'an effort of an agent that is no level',
        file: (valid) => withAgent(valid, 'planner', { effort: 'extreme' }),
        problem:
          'agents.planner.effort: Invalid option: expected one of "low"|"medium"|"high"|"xhigh"|"max"',
      },
      {
        name: 'a default effort that is no level',
        file: (valid) => withDefaults(valid, { effort: 'none' }),
        problem:
          'defaults.effort: Invalid option: expected one of "low"|"medium"|"high"|"xhigh"|"max"',
      },
      {
        name: 'max_attempts under 1',
        file: (valid) => withDefaults(valid, { max_attempts: 0 }),
        problem: 'defaults.max_attempts: Too small: expected number to be >=1',
      },
      {
        name: 'max_attempts over 5',
        file: (valid) => withDefaults(valid, { max_attempts: 6 }),
        problem: 'defaults.max_attempts: Too big: expected number to be <=5',
      },
      {
        name: 'a default max_rounds over 5',
        file: (valid) => withDefaults(valid, { max_rounds: 6 }),
        problem: 'defaults.max_rounds: Too big: expected number to be <=5',
      },
      {
        name: "a station's max_rounds under 1",
        file: (valid) => withStation(valid, 'review', { max_rounds: 0 }),
        problem: 'stations.review.max_rounds: Too small: expected number to be >=1',
      },
      {
        name: 'a max_rounds that is not a whole number',
        file: (valid) => withDefaults(valid, { max_rounds: 1.5 }),
        problem: 'defaults.max_rounds: Invalid input: expected int, received number',
      },
      {
        name: "a skill's content over 64 KB",
        file: (valid) =>
          withSkill(valid, 'team_standards', {
            content: 'x'.repeat(Pipelines.MAX_SKILL_BYTES + 1),
          }),
        problem: 'skills.team_standards.content: is over 64 KB',
      },
      {
        name: 'a station whose system prompt is over 200 KB, naming the station',
        file: (valid) => {
          const system_prompt: string = 'x'.repeat(Pipelines.MAX_PROMPT_BYTES / 3);
          const agents: object = {
            ...valid.agents,
            builder: { ...valid.agents.builder, system_prompt },
            simplifier: { ...valid.agents.simplifier, system_prompt },
            standards: { ...valid.agents.standards, system_prompt },
          };

          return { ...valid, agents };
        },
        problem: 'stations.build: its prompt is over 200 KB',
      },
    ])('should refuse $name, naming the problem', async function ({ file, problem }) {
      const invalidFile: unknown = file(valid);
      const path: string = await write(invalidFile);
      const expected: Error = invalid(path, [problem]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it('should name every problem of the shape of a file with several', async function () {
      const path: string = await write({
        ...valid,
        version: 3,
        defaults: { ...valid.defaults, max_attempts: 9 },
        agents: { ...valid.agents, planner: { ...valid.agents.planner, title: undefined } },
      });

      const expected: Error = invalid(path, [
        'version: Invalid input: expected 1',
        'defaults.max_attempts: Too big: expected number to be <=5',
        'agents.planner.title: Invalid input: expected string, received undefined',
      ]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it('should name every empty text and every name that is not defined in a file with several', async function () {
      const file: PipelineFile = {
        ...valid,
        agents: {
          ...valid.agents,
          planner: { ...valid.agents.planner, system_prompt: '' },
          reviewer: { ...valid.agents.reviewer, skills: ['review_threads'] },
        },
        skills: { team_standards: { description: 'The rules', content: ' ' } },
        stations: {
          ...valid.stations,
          plan: { work: 'architect' },
          build: { ...valid.stations.build, off: ['planner'] },
        },
        risks: { ...valid.risks, R2: { gates: ['deploy_approval'] } },
      };

      const path: string = await write(file);
      const expected: Error = invalid(path, [
        'agents.planner.system_prompt: is empty',
        'skills.team_standards.content: is empty',
        "stations.plan: agent 'architect' is not defined",
        "stations.build.off: 'planner' is not one of its checks or advisors",
        "agents.reviewer.skills: skill 'review_threads' is not defined",
        "risks.R2.gates: gate 'deploy_approval' is not defined",
      ]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it('should name only the problems of the shape when a name is not defined either, which a second start names', async function () {
      const nameOnly: PipelineFile = {
        ...valid,
        stations: { ...valid.stations, build: { work: 'builder', checks: ['ghost'] } },
      };

      const shapeAndName: unknown = { ...nameOnly, version: 2 };
      const first: string = await write(shapeAndName);
      const second: string = await write(nameOnly);
      const shapeProblems: Error = invalid(first, ['version: Invalid input: expected 1']);
      const nameProblems: Error = invalid(second, ["stations.build: agent 'ghost' is not defined"]);

      await expect(pipelineService.load(first)).rejects.toEqual(shapeProblems);
      await expect(pipelineService.load(second)).rejects.toEqual(nameProblems);
    });
  });
});

describe("When loading the chart's pipeline.yaml", function () {
  const seedPath: string = join(__dirname, '../../chart/forge/pipeline.yaml');
  const standardsUsers: string[] = ['builder', 'standards', 'standards_reviewer'];
  // NOTE: a station of the resolved pipeline by the names of its agents
  interface StationNames {
    key: StationKey;
    max_rounds: number;
    work: string;
    checks?: string[];
    advisors?: string[];
  }

  let pipeline: Pipeline;
  let file: PipelineFile;

  // NOTE: every agent of the resolved pipeline, once per station that lists it
  function agents(): PipelineAgent[] {
    const all: PipelineAgent[] = pipeline.stations.flatMap(
      ({ work, checks = [], advisors = [] }) => [work, ...checks, ...advisors],
    );

    return all;
  }

  function isReviewer({ name }: PipelineAgent): boolean {
    const reviewer: boolean = name === 'reviewer';

    return reviewer;
  }

  // NOTE: the placeholders of a text, each once, in name order
  function placeholdersOf(text: string): string[] {
    const names: string[] = [...text.matchAll(Pipelines.PLACEHOLDER)].map(([, name]) => name);
    const once: string[] = [...new Set(names)].toSorted();

    return once;
  }

  function hasTeamStandards({ skills }: PipelineAgent): boolean {
    const has: boolean = skills.some(({ name }) => name === 'team_standards');

    return has;
  }

  beforeAll(async function () {
    const text: string = await readFile(seedPath, 'utf8');
    const yaml: unknown = load(text);

    file = pipelineFileSchema.parse(yaml);
    pipeline = await new PipelineService().load(seedPath);
  });

  it('should load, with the four stations in order and their agents in the order of the file', function () {
    const stations: StationNames[] = pipeline.stations.map(
      ({ key, max_rounds, work, checks, advisors }) => ({
        key,
        max_rounds,
        work: work.name,
        checks: checks?.map(({ name }) => name),
        advisors: advisors?.map(({ name }) => name),
      }),
    );

    expect(stations).toEqual([
      {
        key: 'plan',
        max_rounds: 2,
        work: 'planner',
        checks: ['dod_scope_checker'],
        advisors: ['cost_estimator'],
      },
      {
        key: 'build',
        max_rounds: 2,
        work: 'builder',
        checks: ['silent_failure_hunter', 'test_gap_analyzer', 'simplifier', 'standards'],
        advisors: undefined,
      },
      {
        key: 'review',
        max_rounds: 1,
        work: 'reviewer',
        checks: [
          'typescript_reviewer',
          'postgres_reviewer',
          'security_reviewer',
          'standards_reviewer',
        ],
        advisors: undefined,
      },
      { key: 'deploy', max_rounds: 2, work: 'promoter', checks: undefined, advisors: undefined },
    ]);
  });

  it('should tell a build run how to resolve conflicts: a merge of the base, pushed to the same branch', function () {
    const { conflicts = '' }: PipelineTask = pipeline.tasks.build;
    const sentences: string = conflicts.replaceAll('\n', ' ');

    expect(sentences).toMatch(/^## Merge conflicts {conflicts} {2}For each pull request above, /);
    expect(sentences).toContain("merge it into the pull request's branch");
    expect(sentences).toContain('what both sides meant is kept, then run the tests');
    expect(sentences).toContain('push to the same branch');
    expect(sentences).toContain('Do not rebase, do not force push and open no new pull request.');
  });

  it('should tell a build run sent back at Check the UI what the comments are about, and to take the screenshots again', function () {
    const { ui_changes = '' }: PipelineTask = pipeline.tasks.build;
    const sentences: string = ui_changes.replaceAll('\n', ' ');

    expect(sentences).toMatch(/^## Changes requested at Check the UI {comments} /);
    expect(sentences).toContain('A heading names the screenshot its text is about');
    expect(sentences).toContain('Then take every screen of the plan\'s "UI changes" section again');
    expect(sentences).toContain('Open no new pull request.');
  });

  it('should tell the plan agent to name the screens, states and sizes of a UI change, or None', function () {
    const prompt: string = file.agents.planner.system_prompt.replaceAll(/\s+/g, ' ');

    expect(prompt).toContain('`## UI changes`: "None" when the work changes nothing people see');
    expect(prompt).toContain('columns Repository, Screen, State, How to reach it, Sizes');
    expect(prompt).toContain('At most 3 rows');
    expect(prompt).toContain('desktop (1440x900) and phone (390x844)');
  });

  it('should tell the build agent how to take screenshots, with what data, and when to take none', function () {
    const prompt: string = file.agents.builder.system_prompt.replaceAll(/\s+/g, ' ');

    expect(prompt).toContain('Otherwise take none and do not write `_output/screenshots.json`.');
    expect(prompt).toContain('Open the skill ui-screenshots and follow it.');
    expect(prompt).toContain('Use made-up data only, never real data or a secret');
    expect(prompt).toContain('do not fail: put the reason in `_output/screenshots.json`');
  });

  it("should reproduce today's paths: every risk planned, plan_approval at R2-R3, ui_check and code_review at R1-R3, two attempts", function () {
    expect(pipeline.defaults).toEqual({
      max_attempts: 2,
      max_rounds: 2,
      model: 'claude-opus-5-6',
      effort: 'medium',
    });
    expect(pipeline.gates).toEqual([
      { name: 'plan_approval', title: 'Approve plan', after: 'plan' },
      { name: 'ui_check', title: 'Check the UI', after: 'build' },
      { name: 'code_review', title: 'Check and merge', after: 'review' },
    ]);
    expect(pipeline.risks).toEqual({
      R0: { gates: [] },
      R1: { gates: ['ui_check', 'code_review'] },
      R2: { gates: ['plan_approval', 'ui_check', 'code_review'] },
      R3: { gates: ['plan_approval', 'ui_check', 'code_review'] },
    });
  });

  it('should hold exactly the 14 agents and the 2 skills, every agent used by a station and on', function () {
    const names: string[] = [
      'planner',
      'dod_scope_checker',
      'cost_estimator',
      'builder',
      'silent_failure_hunter',
      'test_gap_analyzer',
      'simplifier',
      'standards',
      'reviewer',
      'typescript_reviewer',
      'postgres_reviewer',
      'security_reviewer',
      'standards_reviewer',
      'promoter',
    ];

    expect(Object.keys(file.agents)).toEqual(names);
    expect(Object.keys(file.skills)).toEqual(['team_standards']);
    expect(agents().map(({ name }) => name)).toEqual(names);
    expect(agents().filter((agent) => 'enabled' in agent && !agent.enabled)).toEqual([]);
  });

  it('should set claude-opus-5-6 as the default model, which every agent takes', function () {
    const models: (string | undefined)[] = agents().map(({ model }) => model);
    const distinct: (string | undefined)[] = [...new Set(models)];

    expect(pipeline.defaults.model).toBe('claude-opus-5-6');
    expect(distinct).toEqual(['claude-opus-5-6']);
  });

  it('should leave the verdict to the system: no system prompt names a VERDICT line', function () {
    const withVerdict: string[] = agents()
      .filter(({ system_prompt }) => system_prompt.includes('VERDICT:'))
      .map(({ name }) => name);

    expect(withVerdict).toEqual([]);
  });

  it('should hold the team standards once, rules 1 to 23, in the team_standards skill', function () {
    const lines: string[] = file.skills.team_standards.content.split('\n');
    const numbers: number[] = lines
      .map((line) => /^(\d+)\. /.exec(line))
      .flatMap((match) => (match ? [Number(match[1])] : []));

    expect(lines[0]).toEqual('## Team standards');
    expect(numbers).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
  });

  it('should give the team standards to the builder and the two standards agents as a skill, not in their prompts', function () {
    const users: PipelineAgent[] = agents().filter(({ name }) => standardsUsers.includes(name));
    const others: PipelineAgent[] = agents().filter(({ name }) => !standardsUsers.includes(name));

    expect(
      users.map(({ name, skills }) => ({ name, skills: skills.map((skill) => skill.name) })),
    ).toEqual(standardsUsers.map((name) => ({ name, skills: ['team_standards'] })));
    expect(
      users.filter(({ system_prompt }) => system_prompt.includes('## Team standards')),
    ).toEqual([]);
    expect(users.filter(({ system_prompt }) => /^1\. Imports:/m.test(system_prompt))).toEqual([]);
    expect(others.filter(hasTeamStandards)).toEqual([]);
  });

  it('should name the team standards by their skill, and every skill a prompt names exists', function () {
    const prompts: string[] = agents().map(({ system_prompt }) => system_prompt);
    const named: string[] = prompts.flatMap((prompt) =>
      [...prompt.matchAll(/your ([a-z][a-z0-9_]*) skill/g)].map(([, name]) => name),
    );

    expect(prompts.filter((prompt) => prompt.includes('standards below'))).toEqual([]);
    expect(named.filter((name) => !Object.hasOwn(file.skills, name))).toEqual([]);
    expect(new Set(named)).toEqual(new Set(['team_standards']));
  });

  it.each([
    { station: 'plan', task: ['description', 'dod', 'title'], changes: ['comments', 'plan'] },
    {
      station: 'build',
      task: ['description', 'key', 'plan', 'repositories', 'title'],
      changes: ['comments'],
    },
    { station: 'review', task: ['description', 'key', 'title'], changes: ['comments'] },
    { station: 'deploy', task: ['key'], changes: [] },
  ] as const)(
    'should give the $station run the ticket in its task through exactly $task, and $changes in its changes',
    function ({ station, task, changes }) {
      const entry: PipelineFile['tasks'][StationKey] = file.tasks[station];

      expect(placeholdersOf(entry.task)).toEqual(task);
      expect(placeholdersOf(entry.changes ?? '')).toEqual(changes);
    },
  );

  it('should keep the ticket out of every agent prompt and brief, and send the worker to its first message', function () {
    const prompts: string[] = Object.values(file.agents).map(({ system_prompt }) => system_prompt);
    const texts: string[] = [...prompts, ...Object.values(file.briefs)];
    const names: string[] = texts.flatMap(placeholdersOf);
    const withTicket: string[] = prompts.filter((prompt) => prompt.includes('## The ticket'));

    expect(new Set(names)).toEqual(
      new Set([...Pipelines.RUN_PLACEHOLDERS, ...Pipelines.BLOCK_PLACEHOLDERS]),
    );

    expect(withTicket).toEqual([]);
    expect(file.briefs.work).toContain('Your task is in the first message.');
  });

  it('should have the builder push before the checks, and open pull requests only at the end', function () {
    const { system_prompt: prompt }: PipelineFile['agents'][string] = file.agents.builder;

    expect(prompt).toContain('Push twice, and open the pull requests only at the end:');
    expect(prompt).toContain(
      "before you start the build, the tests and this run's checks: push\n  your branch.",
    );
    expect(prompt).toContain("Don't push after every commit");
    expect(prompt).not.toContain('nothing needs to be pushed');
  });

  it('should have the builder finish without waiting for CI, as forge waits for it', function () {
    const { system_prompt: prompt }: PipelineFile['agents'][string] = file.agents.builder;

    expect(prompt).toContain("Don't wait for the checks (CI) of that push");
  });

  it("should have the builder keep the status and the checks' results in its commits", function () {
    const { system_prompt: prompt }: PipelineFile['agents'][string] = file.agents.builder;
    const start: number = prompt.indexOf('## Keep the status in your commits');
    const end: number = prompt.indexOf('## Publishing');
    const section: string = prompt.slice(start, end);
    const texts: string[] = [
      'Done: ',
      'Left: ',
      '`git commit --allow-empty -F <file>`',
      'Checked: ',
      'Passed: ',
      'Open:\n',
      'Every status repeats the full current status',
      'Only you write the status.',
      'a status is no reason to push',
    ];

    expect(start).toBeGreaterThan(-1);
    expect(texts.filter((text) => !section.includes(text))).toEqual([]);
  });

  it('should have the reviewer post one summary comment, without inline comments', function () {
    const [reviewer]: PipelineAgent[] = agents().filter(isReviewer);

    expect(reviewer.skills).toEqual([]);
    expect(reviewer.system_prompt).toContain('gh pr review <url> --comment --body-file <file>');
    expect(reviewer.system_prompt).toContain('No inline\ncomments');
  });
});
