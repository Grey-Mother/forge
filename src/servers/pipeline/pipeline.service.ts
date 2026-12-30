import { toSystemPrompt, isString, isEmpty } from '../../helpers/utils';
import { RISK_LEVELS, RiskLevel } from '../tickets/tickets.types';
import { Pipelines } from '../../helpers/constants';
import { ZodSafeParseResult, core } from 'zod';
import * as Types from './pipeline.types';
import { readFile } from 'fs/promises';
import { createHash } from 'crypto';
import { load } from 'js-yaml';

// NOTE: the pipeline is config as code: read once at boot and never written
export class PipelineService {
  constructor(private readonly slackChannel?: string) {}

  // NOTE: throws one error that names every problem of the file, so forge does not start on a bad one
  async load(path: string): Promise<Types.Pipeline> {
    const text: string = await this.read(path);
    const file: Types.PipelineFile = this.parse(path, text);
    const problems: string[] = this.check(file);

    if (!isEmpty(problems)) this.fail(path, problems);

    const config: string = createHash(Pipelines.CONFIG_ALGORITHM)
      .update(text)
      .digest(Pipelines.CONFIG_ENCODING);

    const pipeline: Types.Pipeline = this.resolve(file, config);
    const tooLong: string[] = pipeline.stations.flatMap((station) =>
      this.checkSize(pipeline.briefs, station),
    );

    if (!isEmpty(tooLong)) this.fail(path, tooLong);

    return pipeline;
  }

  private async read(path: string): Promise<string> {
    try {
      const text: string = await readFile(path, Pipelines.ENCODING);

      return text;
    } catch (err) {
      const message: string = this.messageOf(err);
      const failed: never = this.fail(path, [`cannot be read: ${message}`]);

      return failed;
    }
  }

  private parse(path: string, text: string): Types.PipelineFile {
    const yaml: unknown = this.parseYaml(path, text);
    const parsed: ZodSafeParseResult<Types.PipelineFile> = Types.pipelineFileSchema.safeParse(yaml);

    if (!parsed.success) {
      const problems: string[] = parsed.error.issues.map((issue) => this.toProblem(issue));
      const failed: never = this.fail(path, problems);

      return failed;
    }

    return parsed.data;
  }

  private parseYaml(path: string, text: string): unknown {
    try {
      const yaml: unknown = load(text);

      return yaml;
    } catch (err) {
      const message: string = this.messageOf(err);
      const failed: never = this.fail(path, [`is not YAML: ${message}`]);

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

    const message: string = lines.join(Pipelines.NEWLINE);

    throw new Error(message);
  }

  // NOTE: what the schema cannot see: texts that are empty or too long, and names that are not defined
  private check(file: Types.PipelineFile): string[] {
    const problems: string[] = [
      ...Types.BRIEF_KEYS.flatMap((key) =>
        this.checkText(`briefs.${key}`, file.briefs[key], Pipelines.RUN_PLACEHOLDERS),
      ),
      ...this.checkText('briefs.station', file.briefs.station, [
        ...Pipelines.RUN_PLACEHOLDERS,
        ...Pipelines.BLOCK_PLACEHOLDERS,
      ]),
      ...Types.STATION_KEYS.flatMap((key) => this.checkTask(key, file.tasks[key])),
      ...Object.entries(file.agents).flatMap(([name, { system_prompt }]) =>
        this.checkText(`agents.${name}.system_prompt`, system_prompt, Pipelines.RUN_PLACEHOLDERS),
      ),
      ...Object.entries(file.skills).flatMap(([name, skill]) => this.checkContent(name, skill)),
      ...Types.STATION_KEYS.flatMap((key) => this.checkStation(file, key)),
      ...Object.entries(file.agents).flatMap(([name, agent]) =>
        this.checkSkills(file, name, agent),
      ),
      ...RISK_LEVELS.flatMap((level) => this.checkGates(file, level)),
      ...this.checkUiChanges(file),
    ];

    return problems;
  }

  // NOTE: a text forge fills: not empty, and no placeholder but the ones forge fills in that text
  private checkText(where: string, text: string, placeholders: readonly string[]): string[] {
    const filled: boolean = this.hasText(text);
    const unknown: string[] = this.unknownPlaceholders(text, placeholders);
    const problems: string[] = [
      ...(filled ? [] : [`${where}: is empty`]),
      ...unknown.map((name) => `${where}: placeholder '{${name}}' is not one forge fills here`),
    ];

    return problems;
  }

  // NOTE: a task takes the ticket's values; only its changes take the decisions' comments
  private checkTask(
    key: Types.StationKey,
    { task, changes, ui_changes, conflicts, failed_checks }: Types.PipelineTask,
  ): string[] {
    const problems: string[] = [
      ...this.checkText(`tasks.${key}.task`, task, Pipelines.TICKET_PLACEHOLDERS),
      ...(isString(changes)
        ? this.checkText(`tasks.${key}.changes`, changes, [
            ...Pipelines.TICKET_PLACEHOLDERS,
            ...Pipelines.CHANGES_PLACEHOLDERS,
          ])
        : []),
      ...(isString(ui_changes)
        ? this.checkText(`tasks.${key}.ui_changes`, ui_changes, Pipelines.UI_CHANGES_PLACEHOLDERS)
        : []),
      ...(isString(conflicts)
        ? this.checkText(`tasks.${key}.conflicts`, conflicts, Pipelines.CONFLICTS_PLACEHOLDERS)
        : []),
      ...(isString(failed_checks)
        ? this.checkText(
            `tasks.${key}.failed_checks`,
            failed_checks,
            Pipelines.FAILED_CHECKS_PLACEHOLDERS,
          )
        : []),
    ];

    return problems;
  }

  private unknownPlaceholders(text: string, placeholders: readonly string[]): string[] {
    const names: string[] = [...text.matchAll(Pipelines.PLACEHOLDER)].map(([, name]) => name);
    const unknown: string[] = names.filter((name) => !placeholders.includes(name));
    const once: string[] = this.unique(unknown);

    return once;
  }

  // NOTE: the station's system prompt as every run gets it, so a prompt too long never fails inside a pod
  private checkSize(briefs: Types.PipelineBriefs, station: Types.PipelineStation): string[] {
    const prompt: string = toSystemPrompt(briefs, station);
    const fits: boolean = this.fitsPrompt(prompt);
    const limit: number = Pipelines.MAX_PROMPT_BYTES / Pipelines.BYTES_PER_KB;
    const problems: string[] = fits
      ? []
      : [`stations.${station.key}: its prompt is over ${limit} KB`];

    return problems;
  }

  private checkContent(name: string, { content }: Types.FileSkill): string[] {
    const filled: boolean = this.hasText(content);
    const fits: boolean = this.fitsSkill(content);
    const limit: number = Pipelines.MAX_SKILL_BYTES / Pipelines.BYTES_PER_KB;
    const problems: string[] = [
      ...(filled ? [] : [`skills.${name}.content: is empty`]),
      ...(fits ? [] : [`skills.${name}.content: is over ${limit} KB`]),
    ];

    return problems;
  }

  private hasText(text: string): boolean {
    const filled: boolean = text.trim().length > 0;

    return filled;
  }

  private fitsSkill(text: string): boolean {
    const bytes: number = Buffer.byteLength(text);
    const fits: boolean = bytes <= Pipelines.MAX_SKILL_BYTES;

    return fits;
  }

  private fitsPrompt(text: string): boolean {
    const bytes: number = Buffer.byteLength(text);
    const fits: boolean = bytes <= Pipelines.MAX_PROMPT_BYTES;

    return fits;
  }

  private checkStation(file: Types.PipelineFile, key: Types.StationKey): string[] {
    const { work, checks = [], advisors = [], off = [] }: Types.FileStation = file.stations[key];
    const examiners: string[] = [...checks, ...advisors];
    const names: string[] = [work, ...examiners];
    const missing: string[] = names.filter((name) => !Object.hasOwn(file.agents, name));
    const repeated: string[] = names.filter((name, i) => names.indexOf(name) !== i);
    const unknown: string[] = this.unique(missing);
    const twice: string[] = this.unique(repeated);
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

  private isDeploy(key: Types.StationKey): boolean {
    const deploy: boolean = key === 'deploy';

    return deploy;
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

  // NOTE: without it a build sent back at ui_check would run again and not know why
  private checkUiChanges({ tasks, risks }: Types.PipelineFile): string[] {
    const isListed: boolean = RISK_LEVELS.some((level) => risks[level].gates.includes('ui_check'));
    const problems: string[] =
      isListed && !isString(tasks.build.ui_changes)
        ? ['tasks.build.ui_changes: is missing, and a risk lists the gate ui_check']
        : [];

    return problems;
  }

  private unique(names: string[]): string[] {
    const unique: string[] = [...new Set(names)];

    return unique;
  }

  private resolve(file: Types.PipelineFile, config: string): Types.Pipeline {
    const { version, defaults, briefs, tasks, risks }: Types.PipelineFile = file;
    const stations: Types.PipelineStation[] = Types.STATION_KEYS.map((key) =>
      this.resolveStation(file, key),
    );

    const gates: Types.PipelineGate[] = Object.entries(file.gates).map(([name, gate]) => ({
      name,
      ...gate,
    }));

    const pipeline: Types.Pipeline = {
      version,
      defaults,
      briefs,
      tasks,
      stations,
      gates,
      risks,
      config,
    };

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
      ...(this.slackChannel && this.isDeploy(key) && { slack: { channel: this.slackChannel } }),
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

  // NOTE: an agent without a model or an effort takes the pipeline's default; with neither, the field is left out
  private resolveAgent(file: Types.PipelineFile, name: string): Types.PipelineAgent {
    const { title, description, system_prompt, skills = [] }: Types.FileAgent = file.agents[name];
    const { model = file.defaults.model, effort = file.defaults.effort }: Types.FileAgent =
      file.agents[name];

    const agent: Types.PipelineAgent = {
      name,
      title,
      description,
      ...(model && { model, model_from: this.sourceOf(file.agents[name].model) }),
      ...(effort && { effort, effort_from: this.sourceOf(file.agents[name].effort) }),
      system_prompt,
      skills: skills.map((skill) => this.resolveSkill(file, skill)),
    };

    return agent;
  }

  private sourceOf(own?: string): Types.ValueSource {
    const source: Types.ValueSource = own ? 'agent' : 'default';

    return source;
  }

  private resolveSkill(file: Types.PipelineFile, name: string): Types.PipelineSkill {
    const { description, content }: Types.FileSkill = file.skills[name];
    const skill: Types.PipelineSkill = {
      name,
      description,
      content,
    };

    return skill;
  }
}
