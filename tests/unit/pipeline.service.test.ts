import {
  PipelineStation,
  PipelineCheck,
  Pipeline,
} from '../../src/servers/pipeline/pipeline.types';
import { PipelineService } from '../../src/servers/pipeline/pipeline.service';
import { mkdtemp, readFile, writeFile, rm } from 'fs/promises';
import { createHash, randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';

describe('When loading the pipeline file', function () {
  let folder: string;
  let pipelineService: PipelineService;

  // NOTE: the smallest valid file: one agent per station, one skill, one gate
  function validFile(): any {
    return {
      version: 1,
      defaults: { max_attempts: 2, max_rounds: 2 },
      agents: {
        planner: { title: 'Plan agent', description: 'Plans', prompt: ['Plan it.'] },
        builder: {
          title: 'Build agent',
          description: 'Builds',
          skills: ['team_standards'],
          prompt: ['# Build', '', 'Build it.'],
        },
        standards: { title: 'Standards checker', description: 'Checks', prompt: ['Check it.'] },
        simplifier: { title: 'Simplifier', description: 'Simplifies', prompt: ['Cut it.'] },
        cost_estimator: { title: 'Cost estimator', description: 'Prices', prompt: ['Price it.'] },
        reviewer: { title: 'Review agent', description: 'Reviews', prompt: ['Review it.'] },
        promoter: { title: 'Deploy agent', description: 'Deploys', prompt: ['Deploy it.'] },
      },
      skills: {
        team_standards: {
          description: 'The rules',
          content: ['## Team standards', '', '1. Be kind.'],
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
        R0: { skip: ['plan'], gates: [] },
        R1: { gates: ['code_review'] },
        R2: { gates: ['plan_approval', 'code_review'] },
        R3: { gates: ['plan_approval', 'code_review'] },
      },
    };
  }

  async function writeText(text: string): Promise<string> {
    const path: string = join(folder, `${randomUUID()}.json`);

    await writeFile(path, text);

    return path;
  }

  // NOTE: the valid file after `change`, written to a file of its own
  async function write(change: (file: any) => void = () => {}): Promise<string> {
    const file = validFile();

    change(file);

    const path: string = await writeText(JSON.stringify(file));

    return path;
  }

  function invalid(path: string, problems: string[]): Error {
    const lines: string[] = [
      `Invalid pipeline config '${path}':`,
      ...problems.map((problem) => `- ${problem}`),
    ];

    return new Error(lines.join('\n'));
  }

  function stationOf(pipeline: Pipeline, key: PipelineStation['key']): PipelineStation {
    const [station]: PipelineStation[] = pipeline.stations.filter((item) => item.key === key);

    return station;
  }

  beforeAll(async function () {
    folder = await mkdtemp(join(tmpdir(), 'forge-pipeline-'));
  });

  afterAll(async function () {
    await rm(folder, { recursive: true });
  });

  beforeEach(function () {
    pipelineService = new PipelineService();
  });

  describe('When the file is valid', function () {
    it('should resolve it: the stations in order, texts as one string, skills whole, gates as a list', async function () {
      const path: string = await write();
      const text: string = await readFile(path, 'utf8');
      const teamStandards = {
        name: 'team_standards',
        description: 'The rules',
        content: '## Team standards\n\n1. Be kind.',
      };
      const expected: Pipeline = {
        defaults: { max_attempts: 2, max_rounds: 2 },
        stations: [
          {
            key: 'plan',
            max_rounds: 2,
            work: {
              name: 'planner',
              title: 'Plan agent',
              description: 'Plans',
              prompt: 'Plan it.',
              skills: [],
            },
            advisors: [
              {
                name: 'cost_estimator',
                title: 'Cost estimator',
                description: 'Prices',
                prompt: 'Price it.',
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
              prompt: '# Build\n\nBuild it.',
              skills: [teamStandards],
            },
            checks: [
              {
                name: 'simplifier',
                title: 'Simplifier',
                description: 'Simplifies',
                prompt: 'Cut it.',
                skills: [],
                enabled: true,
              },
              {
                name: 'standards',
                title: 'Standards checker',
                description: 'Checks',
                prompt: 'Check it.',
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
              prompt: 'Review it.',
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
              prompt: 'Deploy it.',
              skills: [],
            },
          },
        ],
        gates: [
          { name: 'plan_approval', title: 'Approve plan', after: 'plan' },
          { name: 'code_review', title: 'Check and merge', after: 'review' },
        ],
        risks: {
          R0: { skip: ['plan'], gates: [] },
          R1: { gates: ['code_review'] },
          R2: { gates: ['plan_approval', 'code_review'] },
          R3: { gates: ['plan_approval', 'code_review'] },
        },
        source: createHash('sha256').update(text).digest('hex'),
      };

      const pipeline: Pipeline = await pipelineService.load(path);

      expect(pipeline).toEqual(expected);
      expect(pipelineService.getPipeline()).toBe(pipeline);
    });

    it('should give the same source for the same file, and another for a changed one', async function () {
      const path: string = await write();
      const changed: string = await write((file) => {
        file.agents.planner.prompt = ['Plan it well.'];
      });

      const first: Pipeline = await pipelineService.load(path);
      const second: Pipeline = await new PipelineService().load(path);
      const other: Pipeline = await new PipelineService().load(changed);

      expect(second.source).toEqual(first.source);
      expect(other.source).not.toEqual(first.source);
    });

    it('should keep an agent that is off in its place, with enabled false', async function () {
      const path: string = await write((file) => {
        file.stations.build.off = ['simplifier'];
        file.stations.plan.off = ['cost_estimator'];
      });

      const pipeline: Pipeline = await pipelineService.load(path);
      const checks: PipelineCheck[] | undefined = stationOf(pipeline, 'build').checks;
      const advisors: PipelineCheck[] | undefined = stationOf(pipeline, 'plan').advisors;

      expect(checks?.map(({ name, enabled }) => ({ name, enabled }))).toEqual([
        { name: 'simplifier', enabled: false },
        { name: 'standards', enabled: true },
      ]);
      expect(advisors?.map(({ name, enabled }) => ({ name, enabled }))).toEqual([
        { name: 'cost_estimator', enabled: false },
      ]);
    });

    it("should take a station's max_rounds over the default", async function () {
      const path: string = await write((file) => {
        file.defaults.max_rounds = 4;
        file.stations.build.max_rounds = 5;
      });

      const pipeline: Pipeline = await pipelineService.load(path);

      expect(pipeline.stations.map(({ key, max_rounds }) => ({ key, max_rounds }))).toEqual([
        { key: 'plan', max_rounds: 4 },
        { key: 'build', max_rounds: 5 },
        { key: 'review', max_rounds: 1 },
        { key: 'deploy', max_rounds: 4 },
      ]);
    });

    it("should give an agent its own model, or the default's, and none when neither is set", async function () {
      const withDefault: string = await write((file) => {
        file.defaults.model = 'claude-sonnet-5-5';
        file.agents.standards.model = 'claude-haiku-5-5';
      });
      const withoutDefault: string = await write((file) => {
        file.agents.standards.model = 'anthropic/claude-haiku-5-5@20261001';
      });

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

    it('should accept a skill of exactly 64 KB', async function () {
      const path: string = await write((file) => {
        file.skills.team_standards.content = ['x'.repeat(65_536)];
      });

      await expect(pipelineService.load(path)).resolves.toMatchObject({
        source: expect.any(String),
      });
    });
  });

  describe('When the file cannot be used', function () {
    it('should name a missing file as one problem', async function () {
      const path: string = join(folder, `${randomUUID()}.json`);
      const expected: Error = invalid(path, [
        `cannot be read: ENOENT: no such file or directory, open '${path}'`,
      ]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it('should name a file that is not JSON as one problem', async function () {
      const text: string = '{ "version": 1,';
      const path: string = await writeText(text);
      const reason: string = (() => {
        try {
          return JSON.parse(text);
        } catch (err) {
          return (err as Error).message;
        }
      })();

      await expect(pipelineService.load(path)).rejects.toEqual(
        invalid(path, [`is not JSON: ${reason}`]),
      );
    });

    it('should name a file that is not an object as one problem', async function () {
      const path: string = await writeText('[]');

      await expect(pipelineService.load(path)).rejects.toEqual(
        invalid(path, ['Invalid input: expected object, received array']),
      );
    });

    it('should not keep a pipeline it refused', async function () {
      const path: string = await write((file) => {
        file.version = 2;
      });

      await expect(pipelineService.load(path)).rejects.toThrow();

      expect(() => pipelineService.getPipeline()).toThrow(new Error('The pipeline is not loaded'));
    });

    it.each([
      {
        name: 'an unknown version',
        change: (file: any): void => {
          file.version = 2;
        },
        problem: 'version: Invalid input: expected 1',
      },
      {
        name: 'an unknown field at the top',
        change: (file: any): void => {
          file.owners = [];
        },
        problem: 'Unrecognized key: "owners"',
      },
      {
        name: 'an unknown field of an agent',
        change: (file: any): void => {
          file.agents.planner.timeout = 60;
        },
        problem: 'agents.planner: Unrecognized key: "timeout"',
      },
      {
        name: 'an unknown field of a station',
        change: (file: any): void => {
          file.stations.build.role = 'x';
        },
        problem: 'stations.build: Unrecognized key: "role"',
      },
      {
        name: 'a missing station key',
        change: (file: any): void => {
          delete file.stations.deploy;
        },
        problem: 'stations.deploy: Invalid input: expected object, received undefined',
      },
      {
        name: 'an unknown station key',
        change: (file: any): void => {
          file.stations.ship = { work: 'promoter' };
        },
        problem: 'stations: Unrecognized key: "ship"',
      },
      {
        name: 'a station without work',
        change: (file: any): void => {
          delete file.stations.review.work;
        },
        problem: 'stations.review.work: Invalid input: expected string, received undefined',
      },
      {
        name: 'an agent listed twice in one station',
        change: (file: any): void => {
          file.stations.build.checks = ['simplifier', 'standards', 'simplifier'];
        },
        problem: "stations.build: agent 'simplifier' is listed twice",
      },
      {
        name: 'the worker also listed as a check',
        change: (file: any): void => {
          file.stations.build.checks = ['builder'];
        },
        problem: "stations.build: agent 'builder' is listed twice",
      },
      {
        name: 'an agent listed as a check and as an advisor',
        change: (file: any): void => {
          file.stations.build.advisors = ['standards'];
        },
        problem: "stations.build: agent 'standards' is listed twice",
      },
      {
        name: "a name in off that is not one of the station's checks or advisors",
        change: (file: any): void => {
          file.stations.build.off = ['cost_estimator'];
        },
        problem: "stations.build.off: 'cost_estimator' is not one of its checks or advisors",
      },
      {
        name: 'the worker in off',
        change: (file: any): void => {
          file.stations.build.off = ['builder'];
        },
        problem: "stations.build.off: 'builder' is not one of its checks or advisors",
      },
      {
        name: 'a station whose worker is not defined',
        change: (file: any): void => {
          file.stations.deploy.work = 'shipper';
        },
        problem: "stations.deploy: agent 'shipper' is not defined",
      },
      {
        name: 'a station with a check that is not defined',
        change: (file: any): void => {
          file.stations.build.checks = ['ghost'];
        },
        problem: "stations.build: agent 'ghost' is not defined",
      },
      {
        name: 'an agent without a title',
        change: (file: any): void => {
          delete file.agents.planner.title;
        },
        problem: 'agents.planner.title: Invalid input: expected string, received undefined',
      },
      {
        name: 'an agent with an empty title',
        change: (file: any): void => {
          file.agents.planner.title = '';
        },
        problem: 'agents.planner.title: Too small: expected string to have >=1 characters',
      },
      {
        name: 'a gate without a title',
        change: (file: any): void => {
          delete file.gates.code_review.title;
        },
        problem: 'gates.code_review.title: Invalid input: expected string, received undefined',
      },
      {
        name: 'an agent listing a skill that is not defined',
        change: (file: any): void => {
          file.agents.reviewer.skills = ['review_threads'];
        },
        problem: "agents.reviewer.skills: skill 'review_threads' is not defined",
      },
      {
        name: 'an agent with an empty prompt',
        change: (file: any): void => {
          file.agents.planner.prompt = [];
        },
        problem: 'agents.planner.prompt: is empty',
      },
      {
        name: 'an agent whose prompt is only blank lines',
        change: (file: any): void => {
          file.agents.planner.prompt = ['', '  '];
        },
        problem: 'agents.planner.prompt: is empty',
      },
      {
        name: 'a prompt that is one string, not a list of lines',
        change: (file: any): void => {
          file.agents.planner.prompt = 'Plan it.';
        },
        problem: 'agents.planner.prompt: Invalid input: expected array, received string',
      },
      {
        name: 'a skill with empty content',
        change: (file: any): void => {
          file.skills.team_standards.content = [];
        },
        problem: 'skills.team_standards.content: is empty',
      },
      {
        name: 'an agent name that is not snake_case',
        change: (file: any): void => {
          file.agents['Plan-Agent'] = file.agents.planner;
        },
        problem: 'agents.Plan-Agent: is not snake_case',
      },
      {
        name: 'a skill name that is not snake_case',
        change: (file: any): void => {
          file.skills['review-threads'] = file.skills.team_standards;
        },
        problem: 'skills.review-threads: is not snake_case',
      },
      {
        name: 'a gate name that is not snake_case',
        change: (file: any): void => {
          file.gates.codeReview = file.gates.code_review;
        },
        problem: 'gates.codeReview: is not snake_case',
      },
      {
        name: 'a gate after an unknown station',
        change: (file: any): void => {
          file.gates.code_review.after = 'ship';
        },
        problem:
          'gates.code_review.after: Invalid option: expected one of "plan"|"build"|"review"|"deploy"',
      },
      {
        name: 'a risk listing an unknown gate',
        change: (file: any): void => {
          file.risks.R1.gates = ['deploy_approval'];
        },
        problem: "risks.R1.gates: gate 'deploy_approval' is not defined",
      },
      {
        name: 'a risk skipping an unknown station',
        change: (file: any): void => {
          file.risks.R0.skip = ['ship'];
        },
        problem:
          'risks.R0.skip.0: Invalid option: expected one of "plan"|"build"|"review"|"deploy"',
      },
      {
        name: 'a missing risk level',
        change: (file: any): void => {
          delete file.risks.R3;
        },
        problem: 'risks.R3: Invalid input: expected object, received undefined',
      },
      {
        name: 'an unknown risk level',
        change: (file: any): void => {
          file.risks.R4 = { gates: [] };
        },
        problem: 'risks: Unrecognized key: "R4"',
      },
      {
        name: "an agent's model outside the model rule",
        change: (file: any): void => {
          file.agents.planner.model = '-claude opus';
        },
        problem: 'agents.planner.model: is not a model name',
      },
      {
        name: 'a default model outside the model rule',
        change: (file: any): void => {
          file.defaults.model = '';
        },
        problem: 'defaults.model: is not a model name',
      },
      {
        name: 'max_attempts under 1',
        change: (file: any): void => {
          file.defaults.max_attempts = 0;
        },
        problem: 'defaults.max_attempts: Too small: expected number to be >=1',
      },
      {
        name: 'max_attempts over 5',
        change: (file: any): void => {
          file.defaults.max_attempts = 6;
        },
        problem: 'defaults.max_attempts: Too big: expected number to be <=5',
      },
      {
        name: 'a default max_rounds over 5',
        change: (file: any): void => {
          file.defaults.max_rounds = 6;
        },
        problem: 'defaults.max_rounds: Too big: expected number to be <=5',
      },
      {
        name: "a station's max_rounds under 1",
        change: (file: any): void => {
          file.stations.review.max_rounds = 0;
        },
        problem: 'stations.review.max_rounds: Too small: expected number to be >=1',
      },
      {
        name: 'a max_rounds that is not a whole number',
        change: (file: any): void => {
          file.defaults.max_rounds = 1.5;
        },
        problem: 'defaults.max_rounds: Invalid input: expected int, received number',
      },
      {
        name: "a skill's content over 64 KB",
        change: (file: any): void => {
          file.skills.team_standards.content = ['x'.repeat(65_536), ''];
        },
        problem: 'skills.team_standards.content: is over 64 KB',
      },
    ])('should refuse $name, naming the problem', async function ({ change, problem }) {
      const path: string = await write(change);

      await expect(pipelineService.load(path)).rejects.toEqual(invalid(path, [problem]));
    });

    it('should name every problem of the shape of a file with several', async function () {
      const path: string = await write((file) => {
        file.version = 3;
        file.defaults.max_attempts = 9;
        delete file.agents.planner.title;
      });
      const expected: Error = invalid(path, [
        'version: Invalid input: expected 1',
        'defaults.max_attempts: Too big: expected number to be <=5',
        'agents.planner.title: Invalid input: expected string, received undefined',
      ]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });

    it('should name every name that is not defined in a file with several', async function () {
      const path: string = await write((file) => {
        file.stations.plan.work = 'architect';
        file.stations.build.off = ['planner'];
        file.agents.reviewer.skills = ['review_threads'];
        file.risks.R2.gates = ['deploy_approval'];
      });
      const expected: Error = invalid(path, [
        "stations.plan: agent 'architect' is not defined",
        "stations.build.off: 'planner' is not one of its checks or advisors",
        "agents.reviewer.skills: skill 'review_threads' is not defined",
        "risks.R2.gates: gate 'deploy_approval' is not defined",
      ]);

      await expect(pipelineService.load(path)).rejects.toEqual(expected);
    });
  });
});

describe("When loading the chart's pipeline.json", function () {
  const seedPath: string = join(__dirname, '../../chart/forge/pipeline.json');
  const standardsUsers: string[] = ['builder', 'standards', 'standards_reviewer'];
  let pipeline: Pipeline;
  let file: any;

  // NOTE: every agent of the resolved pipeline, once per station that lists it
  function agents(): PipelineStation['work'][] {
    return pipeline.stations.flatMap(({ work, checks = [], advisors = [] }) => [
      work,
      ...checks,
      ...advisors,
    ]);
  }

  beforeAll(async function () {
    file = JSON.parse(await readFile(seedPath, 'utf8'));
    pipeline = await new PipelineService().load(seedPath);
  });

  it('should load, with the four stations in order and their agents in the order of the file', function () {
    const stations = pipeline.stations.map(({ key, max_rounds, work, checks, advisors }) => ({
      key,
      max_rounds,
      work: work.name,
      checks: checks?.map(({ name }) => name),
      advisors: advisors?.map(({ name }) => name),
    }));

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

  it("should reproduce today's paths: R0 skips plan, plan_approval at R2-R3, code_review at R1-R3, two attempts", function () {
    expect(pipeline.defaults).toEqual({ max_attempts: 2, max_rounds: 2 });
    expect(pipeline.gates).toEqual([
      { name: 'plan_approval', title: 'Approve plan', after: 'plan' },
      { name: 'code_review', title: 'Check and merge', after: 'review' },
    ]);
    expect(pipeline.risks).toEqual({
      R0: { skip: ['plan'], gates: [] },
      R1: { gates: ['code_review'] },
      R2: { gates: ['plan_approval', 'code_review'] },
      R3: { gates: ['plan_approval', 'code_review'] },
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
    expect(Object.keys(file.skills)).toEqual(['team_standards', 'review_threads']);
    expect(agents().map(({ name }) => name)).toEqual(names);
    expect(agents().filter((agent) => 'enabled' in agent && !agent.enabled)).toEqual([]);
  });

  it('should set no model, so every run keeps the model of its deployment', function () {
    expect(pipeline.defaults).not.toHaveProperty('model');
    expect(agents().filter((agent) => 'model' in agent)).toEqual([]);
  });

  it('should leave the verdict to the system: no prompt names a VERDICT line', function () {
    const withVerdict: string[] = agents()
      .filter(({ prompt }) => prompt.includes('VERDICT:'))
      .map(({ name }) => name);

    expect(withVerdict).toEqual([]);
  });

  it('should hold the team standards once, rules 1 to 23, in the team_standards skill', function () {
    const content: string[] = file.skills.team_standards.content;
    const numbers: number[] = content
      .map((line) => /^(\d+)\. /.exec(line))
      .flatMap((match) => (match ? [Number(match[1])] : []));

    expect(content[0]).toEqual('## Team standards');
    expect(numbers).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
  });

  it('should give the team standards to the builder and the two standards agents as a skill, not in their prompts', function () {
    const users = agents().filter(({ name }) => standardsUsers.includes(name));
    const others = agents().filter(({ name }) => !standardsUsers.includes(name));

    expect(
      users.map(({ name, skills }) => ({ name, skills: skills.map((skill) => skill.name) })),
    ).toEqual(standardsUsers.map((name) => ({ name, skills: ['team_standards'] })));
    expect(users.filter(({ prompt }) => prompt.includes('## Team standards'))).toEqual([]);
    expect(users.filter(({ prompt }) => /^1\. Imports:/m.test(prompt))).toEqual([]);
    expect(
      others.filter(({ skills }) => skills.some(({ name }) => name === 'team_standards')),
    ).toEqual([]);
  });

  it('should give the reviewer the review_threads skill', function () {
    const [reviewer] = agents().filter(({ name }) => name === 'reviewer');

    expect(reviewer.skills.map(({ name }) => name)).toEqual(['review_threads']);
    expect(reviewer.skills[0].content).toContain('# Review threads on GitHub');
  });
});
