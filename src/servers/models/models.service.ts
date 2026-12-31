import { PipelineStation, PipelineAgent, PipelineCheck } from '../pipeline/pipeline.types';
import { ServiceUnavailableError, BadRequestError } from '../../helpers/errors';
import { toLlmError, LlmClient } from '../../integrations/llm/llm.client';
import { AgentValues, Pipeline } from '../pipeline/pipeline.types';
import { LlmModel } from '../../integrations/llm/llm.types';
import { isString, isEmpty } from '../../helpers/utils';
import { NotFoundError } from '../../helpers/errors';
import { Models } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { Actor } from '../users/users.types';
import { ModelsModel } from './models.model';
import * as Types from './models.types';
import { Context } from 'koa';

// NOTE: the models there are, and which one, with which effort, each agent of the pipeline runs on
export class ModelsService {
  private list?: Types.KnownModels;
  // NOTE: why the latest fetch failed; undefined after one that worked
  private error?: string;
  private fetching?: Promise<void>;

  constructor(
    private readonly modelsModel: ModelsModel,
    // NOTE: undefined without a gateway
    private readonly llmClient: LlmClient | undefined,
    // NOTE: the loaded pipeline
    private readonly pipeline: Pipeline,
  ) {
    if (!llmClient) this.list = this.toBuiltIn();
  }

  async listModels(): Promise<Types.ModelList> {
    await this.refresh();

    const { models: data = [], fetched }: Partial<Types.KnownModels> = this.list ?? {};
    const error: string | undefined = this.error;
    const models: Types.ModelList = {
      metadata: {
        source: this.llmClient ? 'gateway' : 'builtin',
        available: !error,
        ...(fetched && { fetched: new Date(fetched).toISOString() }),
        ...(error && { error }),
      },
      data,
    };

    return models;
  }

  // NOTE: the loaded pipeline, each agent with the model and effort its next run gets
  async getPipeline(): Promise<Pipeline> {
    const settings: Types.AgentSettings[] = await this.modelsModel.list();
    const stations: PipelineStation[] = this.pipeline.stations.map((station) =>
      this.resolveStation(station, settings),
    );

    const pipeline: Pipeline = { ...this.pipeline, stations };

    return pipeline;
  }

  async saveSettings(
    ctx: Context,
    name: string,
    input: Types.SaveSettingsInput,
  ): Promise<Types.AgentSettings> {
    const agent: PipelineAgent | undefined = this.findAgent(name);

    if (!agent) throw new NotFoundError(`Agent '${name}' does not exist`);

    await this.checkModel(name, input);

    const { email }: Actor = ctx.state.user;
    const saved: Types.AgentSettings = await this.modelsModel.transaction(async (model) => {
      const settings: Types.AgentSettings = await this.write(model, agent, input, email);

      return settings;
    });

    const { model, effort }: Types.AgentSettings = saved;

    logger.info(
      { context: ctx.context, agent: name, model, effort },
      'Saved the model and effort of an agent',
    );

    return saved;
  }

  // NOTE: for a ticket's copy too: its prompts and switches, with today's models and efforts
  resolveStation(station: PipelineStation, settings: Types.AgentSettings[]): PipelineStation {
    const { work, checks, advisors }: PipelineStation = station;
    const resolved: PipelineStation = {
      ...station,
      work: this.resolveAgent(work, settings),
      ...(checks && { checks: checks.map((check) => this.resolveCheck(check, settings)) }),
      ...(advisors && {
        advisors: advisors.map((advisor) => this.resolveCheck(advisor, settings)),
      }),
    };

    return resolved;
  }

  private resolveCheck(check: PipelineCheck, settings: Types.AgentSettings[]): PipelineCheck {
    const resolved: PipelineCheck = {
      ...this.resolveAgent(check, settings),
      enabled: check.enabled,
    };

    return resolved;
  }

  private resolveAgent(agent: PipelineAgent, settings: Types.AgentSettings[]): PipelineAgent {
    const {
      model_from: _modelFrom,
      effort_from: _effortFrom,
      effort: _effort,
      model: _model,
      ...rest
    }: PipelineAgent = agent;

    const saved: Types.AgentSettings | undefined = settings.find(({ name }) => name === agent.name);
    // NOTE: an old ticket's copy can name an agent the loaded pipeline no longer has
    const base: PipelineAgent = this.findAgent(agent.name) ?? agent;
    const values: AgentValues = this.toValues(base, saved);
    const resolved: PipelineAgent = { ...rest, ...values };

    return resolved;
  }

  // NOTE: an effort the model does not take is left out, so it never fails a run; a pair saved together was checked as one
  private toValues(base: AgentValues, saved: Types.SettingValues = {}): AgentValues {
    const { model = base.model, effort = base.effort }: Types.SettingValues = saved;
    const isKept: boolean = this.isPair(saved) || this.supports(model, effort);
    const values: AgentValues = {
      ...(model && { model, model_from: saved.model ? 'agent' : base.model_from }),
      ...(isKept && { effort, effort_from: saved.effort ? 'agent' : base.effort_from }),
    };

    return values;
  }

  private isPair({ model, effort }: Types.SettingValues): boolean {
    const isPair: boolean = Boolean(model && effort);

    return isPair;
  }

  private supports(model?: string, effort?: Types.Effort): boolean {
    if (!model || !effort) return false;

    const isSupported: boolean = this.effortsOf(model).includes(effort);

    return isSupported;
  }

  // NOTE: what the gateway declared, when its list is in memory, wins over the table
  private effortsOf(model: string): Types.Effort[] {
    const listed: Types.Model | undefined = this.list?.models.find(({ id }) => id === model);
    const efforts: Types.Effort[] = listed?.efforts ?? this.tableEffortsOf(model);

    return efforts;
  }

  private tableEffortsOf(model: string): Types.Effort[] {
    const row: Types.ModelEfforts | undefined = Models.EFFORTS.find(({ models }) =>
      models.test(model),
    );

    const efforts: Types.Effort[] = row?.efforts ?? [];

    return efforts;
  }

  // NOTE: one that is off counts too
  private findAgent(name: string): PipelineAgent | undefined {
    const agent: PipelineAgent | undefined = this.pipeline.stations
      .flatMap(({ work, checks = [], advisors = [] }) => [work, ...checks, ...advisors])
      .find((listed) => listed.name === name);

    return agent;
  }

  // NOTE: before the transaction, so the lock never waits for the gateway; with nothing to check it is not called
  private async checkModel(name: string, input: Types.SaveSettingsInput): Promise<void> {
    const saved: Types.AgentSettings | undefined = await this.modelsModel.get(name);
    const { effort }: Types.SettingValues = this.merge(input, saved);
    const { model }: Types.SaveSettingsInput = input;

    if (isString(model) || effort) await this.refresh();

    if (isString(model)) this.assertAvailable(model);
  }

  private assertAvailable(model: string): void {
    if (!this.list)
      throw new ServiceUnavailableError(
        'The model cannot be checked: no list of models was ever fetched',
        this.error,
      );

    const ids: string[] = this.list.models.map(({ id }) => id);
    const names: string = ids.join(Models.SEPARATOR);

    if (!ids.includes(model))
      throw new BadRequestError(`Model '${model}' is not available. Use one of: ${names}`);
  }

  private async write(
    model: ModelsModel,
    agent: PipelineAgent,
    input: Types.SaveSettingsInput,
    modified_by: string,
  ): Promise<Types.AgentSettings> {
    const { name }: PipelineAgent = agent;
    const current: Types.AgentSettings | undefined = await model.get(name);
    const values: Types.SettingValues = this.merge(input, current);

    if (values.effort) this.assertFits(agent, values.effort, values.model);

    if (!values.model && !values.effort) {
      await model.delete(name);

      return { name };
    }

    const saved: Types.AgentSettings = await model.save({
      agent: name,
      model: values.model ?? null,
      effort: values.effort ?? null,
      modified: Date.now(),
      modified_by,
    });

    return saved;
  }

  // NOTE: a field that was not sent keeps its saved value, and null clears it
  private merge(
    input: Types.SaveSettingsInput,
    saved: Types.SettingValues = {},
  ): Types.SettingValues {
    const { model = saved.model, effort = saved.effort }: Types.SaveSettingsInput = input;
    const values: Types.SettingValues = { ...(model && { model }), ...(effort && { effort }) };

    return values;
  }

  private assertFits(
    agent: PipelineAgent,
    effort: Types.Effort,
    model: string | undefined = agent.model,
  ): void {
    if (!model)
      throw new BadRequestError(
        `Agent '${agent.name}' has no model, so save a model with its effort`,
      );

    if (this.supports(model, effort)) return;

    const efforts: Types.Effort[] = this.effortsOf(model);
    const names: string = efforts.join(Models.SEPARATOR);
    const allowed: string = isEmpty(efforts) ? 'It takes no effort' : `Use one of: ${names}`;

    throw new BadRequestError(
      `Model '${model}' does not support the effort '${effort}'. ${allowed}`,
    );
  }

  // NOTE: only on demand; callers at the same time wait for one fetch
  private async refresh(): Promise<void> {
    if (!this.llmClient || this.isFresh()) return;

    this.fetching ??= this.fetch(this.llmClient);

    await this.fetching;
  }

  private isFresh(): boolean {
    const { fetched }: Partial<Types.KnownModels> = this.list ?? {};
    const isFresh: boolean = fetched !== undefined && Date.now() - fetched < Models.CACHE_MS;

    return isFresh;
  }

  // NOTE: never throws: a failure keeps the last good list, and the next caller tries again
  private async fetch(llmClient: LlmClient): Promise<void> {
    try {
      const listed: LlmModel[] = await llmClient.listModels();
      const models: Types.Model[] = listed.map((model) => this.toModel(model));

      this.list = { models, fetched: Date.now() };
      this.error = undefined;
    } catch (err) {
      this.error = toLlmError(err);

      logger.warn({ error: this.error }, 'Failed to fetch the list of models of the LLM gateway');
    } finally {
      this.fetching = undefined;
    }
  }

  private toBuiltIn(): Types.KnownModels {
    const models: Types.Model[] = Models.BUILT_IN.map((id) => this.toModel({ id }));
    const list: Types.KnownModels = { models };

    return list;
  }

  private toModel({ id, efforts }: LlmModel): Types.Model {
    const model: Types.Model = { id, efforts: efforts ?? this.tableEffortsOf(id) };

    return model;
  }
}
