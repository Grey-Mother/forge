import { RISK_LEVELS, RiskLevel } from '../tickets/tickets.types';
import { Pipelines } from '../../helpers/constants';
import { ZodSafeParseResult, core } from 'zod';
import { isEmpty } from '../../helpers/utils';
import * as Types from './pipeline.types';
import { readFile } from 'fs/promises';
import { createHash } from 'crypto';

// NOTE: the pipeline is config as code: read once at boot, kept in memory and never written
export class PipelineService {
  private pipeline?: Types.Pipeline;

  // NOTE: throws one error that names every problem of the file, so forge does not start on a bad one
  async load(path: string): Promise<Types.Pipeline> {
    const text: string = await this.read(path);
    const file: Types.PipelineFile = this.parse(path, text);
    const problems: string[] = this.check(file);

    if (!isEmpty(problems)) this.fail(path, problems);

    const source: string = createHash(Pipelines.SOURCE_ALGORITHM)
      .update(text)
      .digest(Pipelines.SOURCE_ENCODING);

    const pipeline: Types.Pipeline = this.resolve(file, source);

    this.pipeline = pipeline;

    return pipeline;
  }

  getPipeline(): Types.Pipeline {
    if (!this.pipeline) throw new Error('The pipeline is not loaded');

    return this.pipeline;
  }

  private async read(path: string): Promise<string> {
    try {
      const text: string = await readFile(path, Pipelines.ENCODING);

      return text;
    } catch (err) {
      const failed: never = this.fail(path, [`cannot be read: ${this.messageOf(err)}`]);

      return failed;
    }
  }

  private parse(path: string, text: string): Types.PipelineFile {
    const json: unknown = this.parseJson(path, text);
    const parsed: ZodSafeParseResult<Types.PipelineFile> = Types.pipelineFileSchema.safeParse(json);

    if (!parsed.success) {
      const problems: string[] = parsed.error.issues.map((issue) => this.toProblem(issue));
      const failed: never = this.fail(path, problems);

      return failed;
    }

    return parsed.data;
  }

  private parseJson(path: string, text: string): unknown {
    try {
      const json: unknown = JSON.parse(text);

      return json;
    } catch (err) {
      const failed: never = this.fail(path, [`is not JSON: ${this.messageOf(err)}`]);

      return failed;
    }
  }

  private messageOf(err: unknown): string {
    const message: string = err instanceof Error ? err.message : String(err);

    return message;
  }

  // NOTE: where in the file, then what is wrong; a problem of the whole file has no path
  private toProblem(issue: core.$ZodIssue): string {
    const where: string = issue.path.join(Pipelines.PATH_SEPARATOR);
    const message: string = this.isInvalidKey(issue) ? issue.issues[0].message : issue.message;
    const problem: string = where ? `${where}: ${message}` : message;

    return problem;
  }

  // NOTE: a bad name of an agent, a skill or a gate; what is wrong with it is in the key's own issue
  private isInvalidKey(issue: core.$ZodIssue): issue is core.$ZodIssueInvalidKey {
    const invalidKey: boolean = issue.code === 'invalid_key';

    return invalidKey;
  }

  private fail(path: string, problems: string[]): never {
    const lines: string[] = [
      `Invalid pipeline config '${path}':`,
      ...problems.map((problem) => `${Pipelines.PROBLEM_PREFIX}${problem}`),
    ];

    throw new Error(lines.join(Pipelines.NEWLINE));
  }

  // NOTE: what the schema cannot see: every name a station, an agent or a risk uses must be defined
  private check(file: Types.PipelineFile): string[] {
    const problems: string[] = [
      ...Types.STATION_KEYS.flatMap((key) => this.checkStation(file, key)),
      ...Object.entries(file.agents).flatMap(([name, agent]) =>
        this.checkSkills(file, name, agent),
      ),
      ...RISK_LEVELS.flatMap((level) => this.checkGates(file, level)),
    ];

    return problems;
  }

  private checkStation(file: Types.PipelineFile, key: Types.StationKey): string[] {
    const { work, checks = [], advisors = [], off = [] }: Types.FileStation = file.stations[key];
    const examiners: string[] = [...checks, ...advisors];
    const names: string[] = [work, ...examiners];
    const unknown: string[] = this.unique(
      names.filter((name) => !Object.hasOwn(file.agents, name)),
    );
    const twice: string[] = this.unique(names.filter((name, i) => names.indexOf(name) !== i));
    const notListed: string[] = off.filter((name) => !examiners.includes(name));
    const problems: string[] = [
      ...unknown.map((name) => `stations.${key}: agent '${name}' is not defined`),
      ...twice.map((name) => `stations.${key}: agent '${name}' is listed twice`),
      ...notListed.map(
        (name) => `stations.${key}.off: '${name}' is not one of its checks or advisors`,
      ),
    ];

    return problems;
  }

  private checkSkills(file: Types.PipelineFile, name: string, agent: Types.FileAgent): string[] {
    const { skills = [] }: Types.FileAgent = agent;
    const unknown: string[] = skills.filter((skill) => !Object.hasOwn(file.skills, skill));
    const problems: string[] = unknown.map(
      (skill) => `agents.${name}.skills: skill '${skill}' is not defined`,
    );

    return problems;
  }

  private checkGates(file: Types.PipelineFile, level: RiskLevel): string[] {
    const unknown: string[] = file.risks[level].gates.filter(
      (gate) => !Object.hasOwn(file.gates, gate),
    );

    const problems: string[] = unknown.map(
      (gate) => `risks.${level}.gates: gate '${gate}' is not defined`,
    );

    return problems;
  }

  private unique(names: string[]): string[] {
    const unique: string[] = [...new Set(names)];

    return unique;
  }

  private resolve(file: Types.PipelineFile, source: string): Types.Pipeline {
    const { defaults, risks }: Types.PipelineFile = file;
    const stations: Types.PipelineStation[] = Types.STATION_KEYS.map((key) =>
      this.resolveStation(file, key),
    );

    const gates: Types.PipelineGate[] = Object.entries(file.gates).map(([name, gate]) => ({
      name,
      ...gate,
    }));

    const pipeline: Types.Pipeline = { defaults, stations, gates, risks, source };

    return pipeline;
  }

  // NOTE: an empty list of checks or advisors is left out, as a field with no value is
  private resolveStation(file: Types.PipelineFile, key: Types.StationKey): Types.PipelineStation {
    const { work, checks = [], advisors = [], off = [] }: Types.FileStation = file.stations[key];
    const { max_rounds = file.defaults.max_rounds }: Types.FileStation = file.stations[key];
    const station: Types.PipelineStation = {
      key,
      max_rounds,
      work: this.resolveAgent(file, work),
      ...(!isEmpty(checks) && { checks: checks.map((name) => this.resolveCheck(file, name, off)) }),
      ...(!isEmpty(advisors) && {
        advisors: advisors.map((name) => this.resolveCheck(file, name, off)),
      }),
    };

    return station;
  }

  private resolveCheck(file: Types.PipelineFile, name: string, off: string[]): Types.PipelineCheck {
    const check: Types.PipelineCheck = {
      ...this.resolveAgent(file, name),
      enabled: !off.includes(name),
    };

    return check;
  }

  // NOTE: an agent without a model takes the pipeline's default; with neither, the field is left out
  private resolveAgent(file: Types.PipelineFile, name: string): Types.PipelineAgent {
    const { title, description, prompt, skills = [] }: Types.FileAgent = file.agents[name];
    const { model = file.defaults.model }: Types.FileAgent = file.agents[name];
    const agent: Types.PipelineAgent = {
      name,
      title,
      description,
      ...(model && { model }),
      prompt: prompt.join(Pipelines.NEWLINE),
      skills: skills.map((skill) => this.resolveSkill(file, skill)),
    };

    return agent;
  }

  private resolveSkill(file: Types.PipelineFile, name: string): Types.PipelineSkill {
    const { description, content }: Types.FileSkill = file.skills[name];
    const skill: Types.PipelineSkill = {
      name,
      description,
      content: content.join(Pipelines.NEWLINE),
    };

    return skill;
  }
}
