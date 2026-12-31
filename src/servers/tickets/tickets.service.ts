import { stripNulFromDocument, isDocument, isString, stripNul, isEmpty } from '../../helpers/utils';
import { PullRequestChecks, PullState, Mergeable } from '../../integrations/github/github.types';
import { PipelineStation, PipelineRisk, StationKey, Pipeline } from '../pipeline/pipeline.types';
import { PullRequestReviews, PullRequestReview } from '../../integrations/github/github.types';
import { toSlackError, isSlackDown, SlackClient } from '../../integrations/slack/slack.client';
import { countReviewRounds, isSamePullRequest, isSucceededReview } from '../../helpers/utils';
import { SealedToken, AiProvider, AiProblem } from '../ai-credentials/ai-credentials.types';
import { toEpicDoneMessage, toMergedMessage } from '../../integrations/slack/slack.message';
import { RunAiCredential, FallbackReason } from '../ai-credentials/ai-credentials.types';
import { PullRequestRow, RunEventRow } from '../../integrations/postgres/postgres.types';
import { FALLBACK_REASONS, AI_PROBLEMS } from '../ai-credentials/ai-credentials.types';
import { toGitHubError, GitHubClient } from '../../integrations/github/github.client';
import { isForeignKeyViolation } from '../../integrations/postgres/postgres.errors';
import { toSystemPrompt, toWaitText, isNumber, fill } from '../../helpers/utils';
import { AiCredentialsService } from '../ai-credentials/ai-credentials.service';
import { GitHubPullRequest } from '../../integrations/github/github.types';
import { ArtifactSummary, Artifact } from '../artifacts/artifacts.types';
import { PipelineAgent, PipelineTask } from '../pipeline/pipeline.types';
import { isDecidedByForge, isRequestChanges } from '../../helpers/utils';
import { KafkaProducer } from '../../integrations/kafka/kafka.producer';
import { ownerOf, toLines, toLogin, isSent } from '../../helpers/utils';
import { McpServersService } from '../mcp-servers/mcp-servers.service';
import { ChecksStatus } from '../../integrations/github/github.types';
import { BadRequestError, ConflictError } from '../../helpers/errors';
import { SlackMessage } from '../../integrations/slack/slack.types';
import { GitHubApps } from '../../integrations/github/github.apps';
import { RunMcpServers } from '../mcp-servers/mcp-servers.types';
import { NotFoundError, toLoggable } from '../../helpers/errors';
import { ForbiddenError, AppError } from '../../helpers/errors';
import { ArtifactsModel } from '../artifacts/artifacts.model';
import { RequestContext } from '../../middlewares/context';
import { TicketsModel, toTopRank } from './tickets.model';
import { BudgetService } from '../budget/budget.service';
import { ModelsService } from '../models/models.service';
import { Pagination } from '../../middlewares/paginate';
import { AgentSettings } from '../models/models.types';
import { setTimeout as sleep } from 'timers/promises';
import * as Constants from '../../helpers/constants';
import { ZodSafeParseResult, ZodError } from 'zod';
import { hasGateway } from '../../helpers/setup';
import { logger } from '../../helpers/logger';
import { Actor } from '../users/users.types';
import { can } from '../../helpers/utils';
import * as Types from './tickets.types';
import { env } from '../../helpers/env';
import { randomUUID } from 'crypto';
import { Context } from 'koa';

// NOTE: the only code that moves a ticket past ready; Kafka and GitHub are called after each commit
export class TicketsService {
  readonly shutdownPriority: number = Constants.ShutdownPriorities.TICKETS;

  private sweepTimer?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  private sweepingGitHub?: Promise<void>;
  private readonly posting: Set<Promise<void>> = new Set();
  private closing: boolean = false;
  // NOTE: why a state cannot take an input, as the 409 tells a person
  private readonly refusals: Record<Types.PipelineInput['type'], string> = {
    created: 'only a backlog or a stopped ticket can be started',
    retried: 'only a backlog or a stopped ticket can be started',
    cancelled: 'a done or cancelled ticket cannot be cancelled',
    run_ended: 'it does not wait for this run to end',
    checks_ended: 'it does not wait for checks',
    gate_decided: 'it does not wait at this gate',
    merged: 'it is not being merged',
    merge_failed: 'it is not being merged',
    parts_ended: 'it does not wait for its tasks',
  };

  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly artifactsModel: ArtifactsModel,
    // NOTE: undefined with RUN_QUEUE=poll: the controller asks for the runs, and nothing is published
    private readonly producer: KafkaProducer | undefined,
    // NOTE: the GitHub App of each organization; a call goes out as the App of the repository's owner
    private readonly github: GitHubApps,
    // NOTE: the loaded pipeline, stamped on every new ticket, and again on one that leaves the backlog
    private readonly pipeline: Pipeline,
    private readonly budgetService: BudgetService,
    private readonly aiCredentialsService: AiCredentialsService,
    private readonly mcpServersService: McpServersService,
    private readonly modelsService: ModelsService,
    // NOTE: undefined while SLACK_CHANNEL is unset: a merged ticket is then done at once
    private readonly slack?: SlackClient,
  ) {}

  // NOTE: who the agent is, from the ticket's pipeline with today's models and efforts, and what to do in this run, from its task wording and the ticket
  async getRunInstructions(ctx: Context): Promise<Types.RunInstructions> {
    const ticket: Types.Ticket = ctx.state.ticket;
    const run: Types.RunSummary = this.getOpenRun(ticket, ctx.params.run_id);
    const pipeline: Pipeline = await this.getTicketPipeline(ticket.id);
    const station: PipelineStation = await this.getRunStation(pipeline, run);
    const entry: PipelineTask = this.getStationTask(
      ctx.context,
      ticket,
      run,
      pipeline,
      station.key,
    );

    const { model, effort }: PipelineAgent = station.work;
    const systemPrompt: string = toSystemPrompt(pipeline.briefs, station);
    const task: string = await this.getTask(ctx.context, ticket, run, station.key, entry);
    const context: Types.RunContext = this.getContext(ticket);
    const instructions: Types.RunInstructions = {
      ...(model && { model }),
      ...(effort && { effort }),
      context,
      task,
      system_prompt: systemPrompt,
      subagents: this.toSubagents(station),
    };

    this.warnOversized(ctx.context, ticket, run, instructions);
    this.warnPlanless(ctx.context, ticket, run);

    return instructions;
  }

  // NOTE: those that are on, as the system prompt has a block for each
  private toSubagents({ checks = [], advisors = [] }: PipelineStation): Types.RunSubagent[] {
    const subagents: Types.RunSubagent[] = [...checks, ...advisors]
      .filter(({ enabled }) => enabled)
      .map(({ name, model, effort }) => ({
        name,
        ...(model && { model }),
        ...(effort && { effort }),
      }));

    return subagents;
  }

  // NOTE: the code is checked before anything is read, so a pod learns nothing of a run that is not its own
  async getRunAiCredential(ctx: Context, provider: AiProvider): Promise<RunAiCredential> {
    const { id: ticketId, run_id: runId }: Record<string, string> = ctx.params;
    const code: string = ctx.get(Constants.Headers.X_RUN_CODE);
    const opensRun: boolean =
      this.aiCredentialsService.isOn() && this.aiCredentialsService.isRunCode(runId, code);

    if (!opensRun) throw new ForbiddenError('This code does not open this run');

    await this.checkRequested(ticketId, runId);

    const token: string | undefined = await this.readCreatorToken(
      this.ticketsModel,
      ticketId,
      provider,
    );

    if (!token) throw new NotFoundError(`The ticket's creator has no ${provider} plan to use`);

    const isMarked: boolean = await this.ticketsModel.markTokenGiven(runId);

    if (!isMarked) throw this.notRequested(runId);

    logger.info({ context: ctx.context, provider }, 'Gave a run the token of its AI plan');

    return { provider, token };
  }

  // NOTE: as for the token of the AI plan, the code is checked before anything is read
  async getRunMcpServers(ctx: Context): Promise<RunMcpServers> {
    const { id: ticketId, run_id: runId }: Record<string, string> = ctx.params;
    const code: string = ctx.get(Constants.Headers.X_MCP_CODE);
    const opensRun: boolean =
      this.mcpServersService.isOn() && this.mcpServersService.isCode(runId, code);

    if (!opensRun) throw new ForbiddenError('This code does not open this run');

    const { ticket, run }: Types.OpenedRun = await this.checkRequested(ticketId, runId);
    const servers: RunMcpServers = await this.mcpServersService.listForRun(
      ctx.context,
      ticket.organization,
      run.station,
    );

    return servers;
  }

  // NOTE: the ticket before the run: a cancel ends the run too, and must answer 404
  private async checkRequested(ticketId: string, runId: string): Promise<Types.OpenedRun> {
    const ticket: Types.Ticket | undefined = await this.ticketsModel.getById(ticketId);

    if (!ticket) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);

    const run: Types.RunSummary = this.getRecord(ticket, runId);

    this.checkOpen(ticket);

    if (!this.isRequested(run)) throw this.notRequested(runId);

    return { ticket, run };
  }

  private notRequested(runId: string): ForbiddenError {
    const error: ForbiddenError = new ForbiddenError(`Run '${runId}' is no longer requested`);

    return error;
  }

  // NOTE: what a run reads besides its task, read when asked; every run gets every field that has data
  // TODO: add `run` (attempt, previous_error) and `review` (the latest review run's verdicts)
  private getContext(ticket: Types.Ticket): Types.RunContext {
    const contextTicket: Types.ContextTicket = this.toContextTicket(ticket);
    const context: Types.RunContext = { ticket: contextTicket };

    return context;
  }

  // NOTE: the ticket cut down to what a run reads; an artifact goes without its content to keep the instructions small
  private toContextTicket(ticket: Types.Ticket): Types.ContextTicket {
    const { id, key, type, priority, risk, tags, repositories, organization }: Types.Ticket =
      ticket;
    const pullRequests: Types.ContextPullRequest[] = ticket.pull_requests.map(
      ({ repository, number, url, merged }) => ({
        repository,
        number,
        url,
        ...(merged && { merged }),
      }),
    );

    const artifacts: Types.ContextArtifact[] = ticket.artifacts.map(
      ({ id: artifactId, type: artifactType, name }) => ({
        id: artifactId,
        type: artifactType,
        name,
      }),
    );

    const contextTicket: Types.ContextTicket = {
      id,
      key,
      organization,
      type,
      ...(priority && { priority }),
      ...(risk && { risk }),
      tags,
      repositories,
      ...(!isEmpty(pullRequests) && { pull_requests: pullRequests }),
      ...(!isEmpty(artifacts) && { artifacts }),
    };

    return contextTicket;
  }

  listRuns(ctx: Context, { station }: Types.RunFilters): Types.RunList {
    const { runs }: Types.Ticket = ctx.state.ticket;
    const data: Types.RunSummary[] = station ? runs.filter((run) => run.station === station) : runs;
    const list: Types.RunList = { data };

    return list;
  }

  // NOTE: changes nothing: a run stays requested until its agent reports, so the controller sees it again
  async listControllerRuns({
    running = Constants.Common.EMPTY_STRING,
  }: Types.ControllerRunFilters): Promise<Types.ControllerRuns> {
    const waiting: Types.WaitingRun[] = await this.ticketsModel.listRequestedRuns();
    const requested: Types.StationRequested[] = waiting.flatMap((item) =>
      this.toWaitingMessages(item),
    );

    const ids: string[] = running.split(Constants.Common.LIST_SEPARATOR).filter(isSent);
    const ended: string[] = await this.listEnded(ids);
    const list: Types.ControllerRuns = { requested, ended };

    return list;
  }

  // NOTE: the comments on every plan the ticket had, the oldest first
  async listPlanComments(
    ctx: Context,
    filters: Types.PlanCommentFilters,
  ): Promise<Types.PlanCommentList> {
    const ticket: Types.Ticket = ctx.state.ticket;
    const latest: ArtifactSummary | undefined = this.findPlan(ticket);
    const stored: Types.StoredPlanComment[] = await this.ticketsModel.listPlanComments(
      ticket.id,
      filters,
    );

    const data: Types.PlanComment[] = stored.map((comment) => this.toPlanComment(comment, latest));
    const list: Types.PlanCommentList = { metadata: { total: data.length }, data };

    return list;
  }

  // NOTE: under the ticket's lock, so a comment is saved before a decision and goes with it, or gets a 409 after it
  async createPlanComment(
    ctx: Context,
    input: Types.CreatePlanCommentInput,
  ): Promise<Types.PlanComment> {
    const ticketId: string = ctx.params.id;
    const userId: string = ctx.get(Constants.Headers.X_USER_ID);
    const created: Types.StoredPlanComment = await this.ticketsModel.transaction(async (model) => {
      const ticket: Types.PipelineTicket = await this.lockTicket(model, ticketId);

      this.checkTakesComments(ticket);
      await this.checkHasRoom(model, ticket);

      const plan: Artifact = await this.getCommentedPlan(model, ticket, input);
      const fields: Types.NewPlanComment = this.toNewComment(plan, input, ticketId, userId);
      const stored: Types.StoredPlanComment = await model.createPlanComment(fields);

      return stored;
    });

    const comment: Types.PlanComment = { ...created, current: true };

    return comment;
  }

  // NOTE: only its author can, and only until it is sent; whatever the gate's state
  async updatePlanComment(
    ctx: Context,
    { body }: Types.UpdatePlanCommentInput,
  ): Promise<Types.PlanComment> {
    const own: Types.OwnPlanComment = this.toOwnComment(ctx);
    const text: string = stripNul(body);
    const updated: Types.StoredPlanComment | undefined = await this.ticketsModel.updatePlanComment(
      own,
      text,
    );

    if (!updated) {
      const refusal: AppError = await this.toCommentRefusal(own);

      throw refusal;
    }

    const artifacts: ArtifactSummary[] = await this.ticketsModel.listArtifacts(own.ticket_id);
    const latest: ArtifactSummary | undefined = this.findPlan({ artifacts });
    const comment: Types.PlanComment = this.toPlanComment(updated, latest);

    return comment;
  }

  // NOTE: as in updatePlanComment
  async deletePlanComment(ctx: Context): Promise<void> {
    const own: Types.OwnPlanComment = this.toOwnComment(ctx);
    const isDeleted: boolean = await this.ticketsModel.deletePlanComment(own);

    if (isDeleted) return;

    const refusal: AppError = await this.toCommentRefusal(own);

    throw refusal;
  }

  private toOwnComment(ctx: Context): Types.OwnPlanComment {
    const own: Types.OwnPlanComment = {
      id: ctx.params.comment_id,
      ticket_id: ctx.params.id,
      user_id: ctx.get(Constants.Headers.X_USER_ID),
    };

    return own;
  }

  // NOTE: read after the write changed nothing, only to say why
  private async toCommentRefusal(own: Types.OwnPlanComment): Promise<AppError> {
    const { id, ticket_id, user_id }: Types.OwnPlanComment = own;
    const found: Types.StoredPlanComment | undefined = await this.ticketsModel.getPlanComment(
      ticket_id,
      id,
    );

    const missing: AppError = new NotFoundError(`Comment '${id}' does not exist`);
    const foreign: AppError = new ForbiddenError('Only its author can change a comment');
    const sent: AppError = new ConflictError(`Comment '${id}' was sent; it can no longer change`);

    if (!found) return missing;

    const refusal: AppError = found.user_id === user_id ? sent : foreign;

    return refusal;
  }

  private toPlanComment(
    comment: Types.StoredPlanComment,
    latest?: Types.PlanVersion,
  ): Types.PlanComment {
    const current: boolean = this.isOnPlan(comment, latest);
    const shown: Types.PlanComment = { ...comment, current };

    return shown;
  }

  // NOTE: at any other time a comment could miss the decision that sends it, or be on a plan a run is replacing
  private checkTakesComments({ key, gate }: Types.PipelineTicket): void {
    if (this.isPlanApproval(gate?.kind)) return;

    throw new ConflictError(
      `${key} is not waiting for plan approval, so its plan takes no comments`,
    );
  }

  // NOTE: under the ticket's lock, so parallel comments cannot pass Tickets.MAX_UNSENT_COMMENTS together
  private async checkHasRoom(
    model: TicketsModel,
    { id, key }: Types.PipelineTicket,
  ): Promise<void> {
    const count: number = await model.countUnsentComments(id);

    if (count < Constants.Tickets.MAX_UNSENT_COMMENTS) return;

    throw new ConflictError(
      `${key} has ${count} unsent comments, and takes at most ${Constants.Tickets.MAX_UNSENT_COMMENTS}; send the plan back or delete some first`,
    );
  }

  // NOTE: the ticket's latest plan, when the comment was written on that very version
  private async getCommentedPlan(
    model: TicketsModel,
    { id, key }: Types.PipelineTicket,
    { artifact_id, version }: Types.CreatePlanCommentInput,
  ): Promise<Artifact> {
    const artifacts: ArtifactSummary[] = await model.listArtifacts(id);
    const artifactsModel: ArtifactsModel = model.artifacts();
    const plan: Artifact | undefined = await this.getPlan({ artifacts }, artifactsModel);
    const isPlanOfTicket: boolean = artifacts.some(
      (artifact) => artifact.id === artifact_id && this.isPlanArtifact(artifact),
    );

    if (!plan || !isPlanOfTicket)
      throw new BadRequestError(`Artifact '${artifact_id}' is not a plan of ${key}`);

    const isLatest: boolean =
      plan.id === artifact_id && Date.parse(version) === Date.parse(plan.modified);

    if (!isLatest) {
      throw new ConflictError(
        `This is not the latest version of ${key}'s plan; comment on artifact ${plan.id}, version ${plan.modified}`,
      );
    }

    return plan;
  }

  private toNewComment(
    { id, modified, content }: Artifact,
    input: Types.CreatePlanCommentInput,
    ticketId: string,
    userId: string,
  ): Types.NewPlanComment {
    const { start_line, end_line = start_line, body, anchor }: Types.CreatePlanCommentInput = input;
    const lines: string[] = toLines(content);

    this.checkLines(start_line, end_line, lines.length);

    const { quote = this.toQuote(lines, start_line, end_line) }: Types.CreatePlanCommentInput =
      input;

    const section: string | undefined = this.toSection(lines, start_line);
    const comment: Types.NewPlanComment = {
      ticket_id: ticketId,
      artifact_id: id,
      version: modified,
      start_line,
      end_line,
      quote: stripNul(quote),
      ...(section && { section }),
      body: stripNul(body),
      ...(anchor && { anchor }),
      user_id: userId,
    };

    return comment;
  }

  private checkLines(start: number, end: number, count: number): void {
    if (start <= end && end <= count) return;

    throw new BadRequestError(
      `Lines ${start}-${end} are outside the plan, which has ${count} lines`,
    );
  }

  // NOTE: the lines themselves; blank lines leave nothing to quote
  private toQuote(lines: string[], start: number, end: number): string {
    const text: string = lines.slice(start - 1, end).join(Constants.Tickets.NEWLINE);
    const quote: string = text.trim()
      ? text.slice(0, Constants.Tickets.MAX_QUOTE)
      : Constants.Common.EMPTY_STRING;

    return quote;
  }

  // NOTE: the last heading of level 1 to 3 at or above the line; a `#` in a code block is not one
  private toSection(lines: string[], start: number): string | undefined {
    let isFenced: boolean = false;
    let section: string | undefined;

    for (const line of lines.slice(0, start)) {
      if (Constants.Tickets.CODE_FENCE.test(line)) isFenced = !isFenced;

      const isHeading: boolean = !isFenced && Constants.Tickets.HEADING.test(line);
      const heading: string = isHeading ? this.toHeadingText(line) : Constants.Common.EMPTY_STRING;

      if (heading) section = heading;
    }

    return section;
  }

  private toHeadingText(line: string): string {
    const text: string = line
      .replace(Constants.Tickets.HEADING, Constants.Common.EMPTY_STRING)
      .trim()
      .replace(Constants.Tickets.HEADING_CLOSE, Constants.Common.EMPTY_STRING)
      .replace(Constants.Tickets.HEADING_MARKS, Constants.Common.EMPTY_STRING)
      .trim();

    return text;
  }

  // NOTE: an ended run too, as the same Run its report answers
  async getRun(ctx: Context): Promise<Types.RunResource> {
    const ticket: Types.Ticket = ctx.state.ticket;
    const runId: string = ctx.params.run_id;
    const stored: Types.StoredRun | undefined = await this.ticketsModel.getStoredRun(
      ticket.id,
      runId,
    );

    if (!stored) throw new NotFoundError(`Run '${runId}' does not exist`);

    const { run, outcome }: Types.StoredRun = stored;
    const resource: Types.RunResource = this.toResource(ticket.id, run, outcome);

    return resource;
  }

  // NOTE: the copy stamped on the ticket; the ticket may be deleted since ticketById read it
  private async getTicketPipeline(ticketId: string): Promise<Pipeline> {
    const copy: Pipeline | undefined = await this.ticketsModel.getPipeline(ticketId);

    if (!copy) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);

    return copy;
  }

  async listTickets(ctx: Context, filters: Types.TicketFilters): Promise<Types.TicketList> {
    const pagination: Pagination = ctx.state.pagination;
    const { page, limit }: Pagination = pagination;
    const { data, total }: Types.TicketPage = await this.ticketsModel.list(filters, pagination);
    const ids: string[] = data.map(({ id }) => id);
    const rows: Types.PartRow[] = await this.ticketsModel.listParts(ids);
    const shown: Types.TicketSummary[] = data.map((ticket) => ({
      ...ticket,
      ...this.toEpicFields(ticket, rows),
    }));

    const list: Types.TicketList = { metadata: { limit, page, total }, data: shown };

    return list;
  }

  async getTicket(ctx: Context): Promise<Types.Ticket> {
    const ticket: Types.Ticket = await this.withParts(this.ticketsModel, ctx.state.ticket);

    return ticket;
  }

  // NOTE: the ticket as the API answers it: the model reads an epic without its tasks
  private async withParts(model: TicketsModel, ticket: Types.Ticket): Promise<Types.Ticket> {
    const rows: Types.PartRow[] = await model.listParts([ticket.id]);
    const parts: Types.TicketPart[] = rows.map((row) => this.toPart(row));
    const shown: Types.Ticket = {
      ...ticket,
      ...this.toEpicFields(ticket, rows),
      ...(!isEmpty(parts) && { parts }),
    };

    return shown;
  }

  // NOTE: `rows` may hold the tasks of other epics too, as the list reads them all at once
  private toEpicFields(
    { id, cost_usd }: Types.TicketSummary,
    rows: Types.PartRow[],
  ): Types.EpicFields {
    const own: Types.PartRow[] = rows.filter(({ epic_id }) => epic_id === id);

    if (isEmpty(own)) return {};

    const [{ parts_paused }]: Types.PartRow[] = own;
    const parts_progress: Types.PartsProgress = this.toPartsProgress(own, cost_usd);

    return { parts_paused, parts_progress };
  }

  private toPartsProgress(rows: Types.PartRow[], ownCost: number): Types.PartsProgress {
    const cost: number = rows.reduce((sum, { cost_usd }) => sum + cost_usd, ownCost);
    const rounded: string = cost.toFixed(Constants.Database.COST_USD.scale);

    const progress: Types.PartsProgress = {
      total: rows.length,
      done: rows.filter((row) => this.isDone(row)).length,
      cancelled: rows.filter((row) => this.isCancelled(row)).length,
      running: rows.filter(({ status }) => this.isInProgress(status)).length,
      needs_person: rows.filter((row) => this.needsPerson(row)).length,
      cost_usd: Number(rounded),
    };

    return progress;
  }

  private toPart(row: Types.PartRow): Types.TicketPart {
    const { number, id, key, title, status, station }: Types.PartRow = row;
    const { repositories, start_by_hand, waits }: Types.PartRow = row;
    const waits_for: number[] = waits
      .map(({ part_number }) => part_number)
      .filter((part_number) => part_number !== null)
      .toSorted((first, second) => first - second);

    const part: Types.TicketPart = {
      number,
      id,
      key,
      title,
      status,
      station,
      repositories,
      waits_for,
      start_by_hand,
      needs_person: this.needsPerson(row),
    };

    return part;
  }

  // NOTE: one rule for the list and the ticket: a task stopped, or only a person will start it
  private needsPerson(row: Types.PartRow): boolean {
    const { status, start_by_hand, waits }: Types.PartRow = row;

    if (this.isFailed(status) || this.isWaiting(status)) return true;

    if (!this.isBacklog(row)) return false;

    const isBlocked: boolean = waits.some((wait) => this.isCancelled(wait));
    const isReady: boolean = start_by_hand && waits.every((wait) => this.isDone(wait));
    const needsPerson: boolean = isBlocked || isReady;

    return needsPerson;
  }

  // NOTE: under the ticket's lock, so no run opens between finishing its runs and the delete
  async deleteTicketById(ticketId: string): Promise<void> {
    const deleted: boolean = await this.ticketsModel.transaction(async (model) => {
      const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(
        ticketId,
        false,
      );

      if (!ticket) return false;

      await model.finishRuns(ticketId);

      // NOTE: else a task that waited for work nobody did would look ready to start
      if (!this.isDone(ticket)) await model.markStartByHand(ticketId);

      const isDeleted: boolean = await model.deleteById(ticketId);

      return isDeleted;
    });

    if (!deleted) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);
  }

  // NOTE: under the ticket's lock, so parallel attaches cannot pass Artifacts.MAX_PER_TICKET together
  async attachArtifact(
    ctx: Context,
    input: Types.AttachArtifactInput,
  ): Promise<Types.AttachedArtifact> {
    const ticketId: string = ctx.params.id;
    const userId: string = ctx.get(Constants.Headers.X_USER_ID);
    const { id: artifactId }: Types.AttachArtifactInput = input;
    // NOTE: read before the transaction, so an attach never holds two connections of the pool
    const [artifact]: ArtifactSummary[] = await this.artifactsModel.listSummariesByIds([
      artifactId,
    ]);

    const attached: Types.AttachedArtifact = await this.ticketsModel.transaction(
      async (model: TicketsModel): Promise<Types.AttachedArtifact> => {
        const ticket: Types.PipelineTicket = await this.lockTicket(model, ticketId);

        this.checkWork(ctx, ticket.copy, ticket.risk);

        if (!artifact) throw new NotFoundError(`Artifact '${artifactId}' does not exist`);

        const created: boolean = await this.attachOnce(model, ticketId, artifactId, userId);
        const result: Types.AttachedArtifact = { artifact, created };

        return result;
      },
    );

    return attached;
  }

  // NOTE: under the ticket's lock, so its risk cannot lose its gates between the check and the delete
  async detachArtifact(ctx: Context): Promise<void> {
    const ticketId: string = ctx.params.id;
    const artifactId: string = ctx.params.artifact_id;

    const detached: boolean = await this.ticketsModel.transaction(async (model) => {
      const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(
        ticketId,
        false,
      );

      if (!ticket) return false;

      this.checkWork(ctx, ticket.copy, ticket.risk);

      const isDetached: boolean = await model.detachArtifact(ticketId, artifactId);

      return isDetached;
    });

    if (!detached) {
      throw new NotFoundError(`Artifact '${artifactId}' is not attached to ticket '${ticketId}'`);
    }
  }

  // NOTE: in the report's transaction, so an unknown id or going over Artifacts.MAX_PER_TICKET rolls it all back
  async saveRunArtifacts(
    model: TicketsModel,
    ticketId: string,
    artifactIds: string[],
  ): Promise<Types.RunArtifact[]> {
    if (isEmpty(artifactIds)) return [];

    const ids: string[] = [...new Set(artifactIds)];
    // NOTE: calls the model directly because it must use the transaction's model
    const found: ArtifactSummary[] = await model.artifacts().listSummariesByIds(ids);

    this.assertArtifactsExist(ids, found);

    // NOTE: sequential on purpose: the links are written on the transaction's one connection
    for (const id of ids) {
      await this.attachOnce(model, ticketId, id, Constants.Artifacts.AGENT_USER_ID);
    }

    // NOTE: found holds each id once, and assertArtifactsExist made sure every id is in it
    const asSaved: Types.RunArtifact[] = artifactIds.flatMap((artifactId) => {
      const artifact: ArtifactSummary | undefined = found.find(({ id }) => id === artifactId);

      const item: Types.RunArtifact[] = artifact
        ? [{ id: artifact.id, type: artifact.type, name: artifact.name }]
        : [];

      return item;
    });

    return asSaved;
  }

  // NOTE: a report only attaches artifacts the agent created first; it never creates one
  private assertArtifactsExist(ids: string[], found: ArtifactSummary[]): void {
    const foundIds: string[] = found.map(({ id }) => id);
    const missing: string | undefined = ids.find((id) => !foundIds.includes(id));

    if (missing) throw new BadRequestError(`Artifact '${missing}' does not exist`);
  }

  async publishStationRequested(
    context: RequestContext,
    input: Types.StationRequested,
  ): Promise<Types.StationRequested> {
    const { run_id, ticket_id, ticket_key, station, attempt }: Types.StationRequested = input;
    const log: Record<string, unknown> = {
      context,
      run_id,
      ticket_id,
      ticket_key,
      station,
      attempt,
    };

    try {
      const event: Types.StationRequested = Types.stationRequestedSchema.parse(input);

      if (!this.producer) {
        logger.info(log, 'Run waits for the controller to ask for it');

        return event;
      }

      await this.sendStationRequested(this.producer, context, event);

      logger.info(log, 'Published station.requested');

      return event;
    } catch (err) {
      logger.error({ err, ...log }, 'Failed to publish station.requested');

      throw err;
    }
  }

  // NOTE: keyed by ticket_key, so the events of one ticket go to the same partition
  private async sendStationRequested(
    producer: KafkaProducer,
    context: RequestContext,
    event: Types.StationRequested,
  ): Promise<void> {
    const requestId: string | undefined = context[Constants.Headers.X_REQUEST_ID];

    await producer.send({
      topic: env.KAFKA_STATION_REQUESTED_TOPIC,
      acks: env.KAFKA_ACKS,
      messages: [
        {
          key: event.ticket_key,
          value: JSON.stringify(event),
          headers: requestId ? { [Constants.Headers.X_REQUEST_ID]: requestId } : {},
        },
      ],
    });
  }

  // NOTE: false when the ticket already has the artifact; only a new link counts against the limit
  private async attachOnce(
    model: TicketsModel,
    ticketId: string,
    artifactId: string,
    userId: string,
  ): Promise<boolean> {
    const exists: boolean = await model.hasArtifact(ticketId, artifactId);

    if (exists) return false;

    const count: number = await model.countArtifacts(ticketId);
    const isFull: boolean = this.isFull(count);

    if (isFull) {
      throw new ConflictError(
        `Ticket '${ticketId}' has ${Constants.Artifacts.MAX_PER_TICKET} artifacts`,
      );
    }

    await model.attachArtifact(ticketId, artifactId, userId);

    return true;
  }

  private isFull(count: number): boolean {
    const isFull: boolean = count >= Constants.Artifacts.MAX_PER_TICKET;

    return isFull;
  }

  // NOTE: from the ticket's copy, but each agent's model and effort are today's
  private async getRunStation(pipeline: Pipeline, run: Types.RunSummary): Promise<PipelineStation> {
    const found: PipelineStation | undefined = pipeline.stations.find(
      ({ key }) => key === run.station,
    );

    if (!found) throw new NotFoundError(`Run '${run.id}' has no station in the pipeline`);

    const settings: AgentSettings[] = await this.ticketsModel.settings().list();
    const station: PipelineStation = this.modelsService.resolveStation(found, settings);

    return station;
  }

  // NOTE: a ticket stamped before pipelines had tasks has none for the run's station: no wording is made up for it, and the 404 is logged since this route's body is not
  private getStationTask(
    context: RequestContext,
    ticket: Types.Ticket,
    run: Types.RunSummary,
    pipeline: Pipeline,
    station: StationKey,
  ): PipelineTask {
    const entry: PipelineTask | undefined = pipeline.tasks?.[station];

    if (!entry) {
      logger.warn(
        { ...this.logFields(context, ticket), run_id: run.id, station },
        "A run's station has no task in the ticket's pipeline",
      );

      throw new NotFoundError(
        `Ticket '${ticket.id}' has a pipeline without a task for the ${station} station`,
      );
    }

    return entry;
  }

  // NOTE: the station's task with the ticket as it is now, so a retry sees an edit; then its changes
  private async getTask(
    context: RequestContext,
    ticket: Types.Ticket,
    run: Types.RunSummary,
    station: StationKey,
    entry: PipelineTask,
  ): Promise<string> {
    // NOTE: the plan's content can be large, so it is read only for a task whose wording takes it
    const plan: Artifact | undefined = this.takesPlan(entry)
      ? await this.getPlan(ticket)
      : undefined;

    const values: Types.TicketValues = this.ticketValuesOf(ticket, plan?.content);
    const decisions: Types.Gate[] = await this.listChangesRequested(ticket.id, station);
    const comments: Types.StoredPlanComment[] = isEmpty(decisions)
      ? []
      : await this.listSentComments(ticket.id, station);

    const sent: Types.SentPlanComments = { comments, shown: plan ?? this.findPlan(ticket) };
    const sections: string[] = [
      fill(entry.task, values),
      ...this.toChanges(entry, values, decisions, sent),
      ...this.toUiChanges(entry, station, ticket),
      ...this.toConflicts(entry, station, ticket),
      ...this.toFailedChecks(entry, station, ticket),
    ];

    const task: string = sections.join(Constants.Tickets.SECTION_SEPARATOR);

    this.warnUnheard(context, ticket, run, entry, comments);

    return task;
  }

  private takesPlan({ task, changes }: PipelineTask): boolean {
    const takes: boolean = [task, changes].some((text) =>
      text?.includes(Constants.Pipelines.PLAN_PLACEHOLDER),
    );

    return takes;
  }

  // NOTE: every decision that asked for changes at the station's gate, oldest first; none for a station without one.
  // Not forge's own: an old one names pull requests that no longer conflict
  private async listChangesRequested(ticketId: string, station: StationKey): Promise<Types.Gate[]> {
    const kind: Types.GateKind | undefined = Constants.CHANGES_GATES[station];

    if (!kind) return [];

    const decisions: Types.Gate[] = await this.ticketsModel.listGates(
      ticketId,
      kind,
      'changes_requested',
    );

    const asked: Types.Gate[] = decisions.filter((gate) => !isDecidedByForge(gate));

    return asked;
  }

  // NOTE: only a plan run gets them, by their place in the plan
  private async listSentComments(
    ticketId: string,
    station: StationKey,
  ): Promise<Types.StoredPlanComment[]> {
    if (!this.isPlan(station)) return [];

    const comments: Types.StoredPlanComment[] = await this.ticketsModel.listPlanComments(ticketId, {
      sent: true,
    });

    const placed: Types.StoredPlanComment[] = comments.toSorted(
      (first, second) => first.start_line - second.start_line,
    );

    return placed;
  }

  // NOTE: none until a person asked for changes, and none for a task without a changes wording
  private toChanges(
    { changes }: PipelineTask,
    values: Types.TicketValues,
    decisions: Types.Gate[],
    sent: Types.SentPlanComments,
  ): string[] {
    if (!changes || isEmpty(decisions)) return [];

    const comments: string = decisions
      .flatMap((decision) => [this.toComment(decision), ...this.toLineComments(decision, sent)])
      .join(Constants.Tickets.NEWLINE);

    const changesValues: Types.ChangesValues = { ...values, comments };
    const filled: string = fill(changes, changesValues);

    return [filled];
  }

  // NOTE: what people asked for at ui_check since they last approved one, oldest first: an approved round is settled
  private toUiChanges(
    { ui_changes }: PipelineTask,
    station: StationKey,
    { gates }: Types.Ticket,
  ): string[] {
    const checks: Types.Gate[] = gates.filter(({ kind }) => this.isUiCheck(kind));
    const approved: number = checks.findLastIndex(({ status }) => this.isApprovedStatus(status));
    const start: number = approved + 1;
    const asked: Types.Gate[] = checks
      .slice(start)
      .filter(({ status }) => this.isChangesRequested(status));

    if (!ui_changes || !this.isBuild(station) || isEmpty(asked)) return [];

    const comments: string = asked
      .map((decision) => this.toComment(decision))
      .join(Constants.Tickets.NEWLINE);

    const filled: string = fill(ui_changes, { comments });

    return [filled];
  }

  // NOTE: none unless a pull request the build is to fix conflicts with its base branch, and none for a task without the wording
  private toConflicts(
    { conflicts }: PipelineTask,
    station: StationKey,
    ticket: Types.Ticket,
  ): string[] {
    const items: string[] = ticket.pull_requests
      .filter(({ merged }) => !merged)
      .flatMap((pull) => this.toConflictItems(pull));

    if (!conflicts || !this.isBuild(station) || isEmpty(items)) return [];

    const list: string = items.join(Constants.Tickets.NEWLINE);
    const filled: string = fill(conflicts, { conflicts: list });

    return [filled];
  }

  // NOTE: one list item for one that conflicts, `- owner/name#12: conflicts with its base branch main`
  private toConflictItems(pull: Types.TicketPullRequest): string[] {
    const { conflicts_with }: Types.TicketPullRequest = pull;

    if (!conflicts_with) return [];

    const key: string = this.toPullKey(pull);
    const item: string = `${Constants.Tickets.LIST_ITEM_PREFIX}${key}:${Constants.Tickets.CONFLICTS_WITH}${conflicts_with}`;

    return [item];
  }

  // NOTE: none unless a pull request the build is to fix has failed checks, and none for a task without the wording
  private toFailedChecks(
    { failed_checks }: PipelineTask,
    station: StationKey,
    ticket: Types.Ticket,
  ): string[] {
    const items: string[] = ticket.pull_requests
      .filter(({ merged }) => !merged)
      .flatMap((pull) => this.toCheckItems(pull));

    if (!failed_checks || !this.isBuild(station) || isEmpty(items)) return [];

    const list: string = items.join(Constants.Tickets.NEWLINE);
    const filled: string = fill(failed_checks, { failed_checks: list });

    return [filled];
  }

  // NOTE: one list item per failed check, `- owner/name#12: <check> (<url>)`
  private toCheckItems(shown: Types.TicketPullRequest): string[] {
    const { failed = [] }: Partial<Types.Checks> = shown.checks ?? {};
    const pull: string = this.toPullKey(shown);
    const items: string[] = failed.map(({ name, url }) => {
      const link: string = url
        ? `${Constants.Tickets.DECIDED_OPEN}${url}${Constants.Tickets.DECIDED_CLOSE}`
        : Constants.Common.EMPTY_STRING;

      const item: string = `${Constants.Tickets.LIST_ITEM_PREFIX}${pull}: ${name}${link}`;

      return item;
    });

    return items;
  }

  // NOTE: one list item per decision, `- <comment> (<decided>)`, its later lines indented; not who decided, an email the model does not need
  private toComment(decision: Types.Gate): string {
    const { comment = Constants.Common.EMPTY_STRING, decided }: Types.Gate = decision;
    const trimmed: string = comment.trim();
    const text: string = trimmed ? trimmed : Constants.Tickets.NO_COMMENT;
    const lines: string = text.replaceAll(
      Constants.Tickets.NEWLINE,
      Constants.Tickets.COMMENT_CONTINUATION,
    );

    const when: string = `${Constants.Tickets.DECIDED_OPEN}${decided}${Constants.Tickets.DECIDED_CLOSE}`;
    const item: string = `${Constants.Tickets.LIST_ITEM_PREFIX}${lines}${when}`;

    return item;
  }

  // NOTE: the line comments that went with the decision, one item under it each: its lines, its quote and its text
  private toLineComments(
    { id }: Types.Gate,
    { comments, shown }: Types.SentPlanComments,
  ): string[] {
    const items: string[] = comments
      .filter(({ gate_id }) => gate_id === id)
      .map((comment) => {
        const label: string = this.toCommentLabel(comment, shown);
        const quote: string[] = this.toQuoteLines(comment);
        const body: string[] = comment.body.trim().split(Constants.Tickets.NEWLINE);
        const lines: string[] = [...quote, ...body].map(
          (line) => `${Constants.Tickets.SUB_ITEM_INDENT}${line}`,
        );

        const item: string = [label, ...lines].join(Constants.Tickets.NEWLINE);

        return item;
      });

    return items;
  }

  private toCommentLabel(
    comment: Types.StoredPlanComment,
    shown: Types.PlanVersion | undefined,
  ): string {
    const { start_line, end_line, section, quote }: Types.StoredPlanComment = comment;
    const lines: string =
      end_line > start_line ? `Lines ${start_line}-${end_line}` : `Line ${start_line}`;

    const label: string = [
      `${Constants.Tickets.SUB_ITEM_PREFIX}${lines}`,
      ...(section ? [`${Constants.Tickets.SECTION_MARK}${section}`] : []),
      ...(this.isOnPlan(comment, shown) ? [] : [Constants.Tickets.EARLIER_VERSION]),
      ...(quote ? [Constants.Tickets.QUOTING] : []),
      Constants.Tickets.LABEL_END,
    ].join(Constants.Common.EMPTY_STRING);

    return label;
  }

  private toQuoteLines({ quote }: Types.StoredPlanComment): string[] {
    if (!quote) return [];

    const lines: string[] = quote
      .split(Constants.Tickets.NEWLINE)
      .map((line) => `${Constants.Tickets.QUOTE_PREFIX}${line}`);

    return lines;
  }

  // NOTE: the same artifact with the same `modified`: an edit in place makes another version of a plan
  private isOnPlan(
    { artifact_id, version }: Types.StoredPlanComment,
    plan?: Types.PlanVersion,
  ): boolean {
    const isOn: boolean = artifact_id === plan?.id && version === plan.modified;

    return isOn;
  }

  // NOTE: a task and a context are not capped, since every comment, the plan and every pull request are sent; one over the size a prompt may be is logged, as this route's body is not
  private warnOversized(
    context: RequestContext,
    ticket: Types.Ticket,
    run: Types.RunSummary,
    { task, context: runContext }: Types.RunInstructions,
  ): void {
    const log: Record<string, unknown> = { ...this.logFields(context, ticket), run_id: run.id };
    const taskBytes: number = Buffer.byteLength(task);
    const contextText: string = JSON.stringify(runContext);
    const contextBytes: number = Buffer.byteLength(contextText);

    if (this.isOversized(taskBytes)) {
      logger.warn({ ...log, bytes: taskBytes }, "A run's task is over the size a prompt may be");
    }

    if (this.isOversized(contextBytes)) {
      logger.warn(
        { ...log, bytes: contextBytes },
        "A run's context is over the size a prompt may be",
      );
    }
  }

  private isOversized(bytes: number): boolean {
    const oversized: boolean = bytes > Constants.Pipelines.MAX_PROMPT_BYTES;

    return oversized;
  }

  // NOTE: a build or a review follows a plan: without one it still gets its task, and the gap is logged
  private warnPlanless(context: RequestContext, ticket: Types.Ticket, run: Types.RunSummary): void {
    const followsPlan: boolean = this.isBuild(run.station) || this.isReview(run.station);
    const plan: ArtifactSummary | undefined = this.findPlan(ticket);

    if (!followsPlan || plan) return;

    logger.warn(
      { ...this.logFields(context, ticket), run_id: run.id, station: run.station },
      'A run follows a plan, and its ticket has no plan artifact',
    );
  }

  // NOTE: a pipeline may leave the plan task's `changes` out: the run still gets its task, and the lost comments are logged
  private warnUnheard(
    context: RequestContext,
    ticket: Types.Ticket,
    run: Types.RunSummary,
    { changes }: PipelineTask,
    comments: Types.StoredPlanComment[],
  ): void {
    if (changes || isEmpty(comments)) return;

    logger.warn(
      { ...this.logFields(context, ticket), run_id: run.id, comments: comments.length },
      "The plan comments did not reach the agent, as the pipeline's plan task has no changes text",
    );
  }

  // NOTE: the ticket's latest plan is the last artifact of type plan attached
  private findPlan({ artifacts }: Pick<Types.Ticket, 'artifacts'>): ArtifactSummary | undefined {
    const latest: ArtifactSummary | undefined = artifacts.findLast((artifact) =>
      this.isPlanArtifact(artifact),
    );

    return latest;
  }

  // NOTE: the ticket's latest plan with its content; undefined without one, or when it was deleted since the ticket was read
  private async getPlan(
    ticket: Pick<Types.Ticket, 'artifacts'>,
    artifactsModel: ArtifactsModel = this.artifactsModel,
  ): Promise<Artifact | undefined> {
    const latest: ArtifactSummary | undefined = this.findPlan(ticket);

    if (!latest) return undefined;

    const plan: Artifact | undefined = await artifactsModel.getById(latest.id);

    return plan;
  }

  private isPlanArtifact({ type }: ArtifactSummary): boolean {
    const plan: boolean = type === 'plan';

    return plan;
  }

  // NOTE: one text per ticket placeholder; no risk counts as UNSET_RISK, and an empty text or list says so, as does no plan
  private ticketValuesOf(
    ticket: Types.Ticket,
    plan: string = Constants.Common.EMPTY_STRING,
  ): Types.TicketValues {
    const { key, title, description, type, priority, dod, repositories, risk, tags }: Types.Ticket =
      ticket;

    const items: string[] = dod.map((item) => `${Constants.Tickets.LIST_ITEM_PREFIX}${item}`);
    const done: string = items.join(Constants.Tickets.NEWLINE);
    const tagged: string = tags.join(Constants.Tickets.TAG_SEPARATOR);
    const repos: string = repositories.join(Constants.Tickets.NEWLINE);
    const values: Types.TicketValues = {
      key,
      title,
      description: this.orNone(description),
      dod: this.orNone(done),
      tags: this.orNone(tagged),
      type,
      priority: priority ?? Constants.Tickets.NONE,
      risk: risk?.level ?? Constants.UNSET_RISK,
      repositories: this.orNone(repos),
      plan: this.orNone(plan),
    };

    return values;
  }

  private orNone(text: string): string {
    const filled: string = text ? text : Constants.Tickets.NONE;

    return filled;
  }

  // NOTE: a run can get its instructions until it ends or its ticket is done or cancelled
  private getOpenRun(ticket: Types.Ticket, runId: string): Types.RunSummary {
    const run: Types.RunSummary = this.getRecord(ticket, runId);

    if (this.isEnded(run.status)) throw new NotFoundError(`Run '${runId}' has ended`);

    this.checkOpen(ticket);

    return run;
  }

  private getRecord(ticket: Types.Ticket, runId: string): Types.RunSummary {
    const run: Types.RunSummary | undefined = ticket.runs.find(({ id }) => id === runId);

    if (!run) throw new NotFoundError(`Run '${runId}' does not exist`);

    return run;
  }

  private checkOpen(ticket: Types.Ticket): void {
    if (this.isCancelled(ticket)) throw new NotFoundError(`Ticket '${ticket.id}' was cancelled`);

    if (this.isDone(ticket)) throw new NotFoundError(`Ticket '${ticket.id}' is done`);
  }

  // NOTE: what a pipeline turns on for a risk; no risk counts as UNSET_RISK
  private pipelineOf(pipeline: Pipeline, risk?: Types.RiskLevel): Types.RiskPipeline {
    const { gates }: PipelineRisk = pipeline.risks[risk ?? Constants.UNSET_RISK];
    const riskPipeline: Types.RiskPipeline = {
      planApproval: this.hasPlanApproval(gates),
      uiCheck: this.hasUiCheck(gates),
      codeReview: this.hasCodeReview(gates),
    };

    return riskPipeline;
  }

  // NOTE: pure, so it is tested as a table; undefined for an input that does not fit the state
  private transition(
    state: Types.PipelineState,
    input: Types.PipelineInput,
  ): Types.Transition | undefined {
    const next: Types.Transition | undefined = this.nextMove(state, input);
    const held: Types.Transition | undefined = this.holdForBudget(state, input, next);

    return held;
  }

  private nextMove(
    state: Types.PipelineState,
    input: Types.PipelineInput,
  ): Types.Transition | undefined {
    switch (input.type) {
      case 'created':
      case 'retried':
      case 'cancelled': {
        const next: Types.Transition | undefined = this.transitionByPerson(state, input);

        return next;
      }
      case 'run_ended':
      case 'gate_decided': {
        const next: Types.Transition | undefined = this.transitionByStation(state, input);

        return next;
      }
      case 'checks_ended':
      case 'parts_ended':
      case 'merged':
      case 'merge_failed': {
        const next: Types.Transition | undefined = this.transitionByForge(state, input);

        return next;
      }
      default: {
        const unhandled: never = input;

        return unhandled;
      }
    }
  }

  // NOTE: the held run waits at its station (requestRun's); merges and cancels request none; an approved budget gate passes, as overCap is still true then
  private holdForBudget(
    state: Types.PipelineState,
    input: Types.PipelineInput,
    next?: Types.Transition,
  ): Types.Transition | undefined {
    if (!next || !state.overCap || this.isBudgetDecided(input)) return next;

    const request: Types.RequestRunAction | undefined = next.actions.find((action) =>
      this.isRequestRun(action),
    );

    if (!request) return next;

    const payer: Types.StationPayer | undefined = state.payers?.[request.station];

    if (this.isPaidByPlan(payer)) return next;

    const held: Types.Transition = this.wait(next.state, 'budget');

    return held;
  }

  private isBudgetDecided(input: Types.PipelineInput): input is Types.GateDecidedInput {
    const budget: boolean = this.isGateDecided(input) && this.isBudget(input.kind);

    return budget;
  }

  private isGateDecided(input: Types.PipelineInput): input is Types.GateDecidedInput {
    const decided: boolean = input.type === 'gate_decided';

    return decided;
  }

  private isBudget(kind: Types.GateKind): boolean {
    const budget: boolean = kind === 'budget';

    return budget;
  }

  private isRequestRun(action: Types.PipelineAction): action is Types.RequestRunAction {
    const requestsRun: boolean = action.type === 'request_run';

    return requestsRun;
  }

  private transitionByPerson(
    state: Types.PipelineState,
    input: Types.PersonInput,
  ): Types.Transition | undefined {
    switch (input.type) {
      case 'created': {
        const next: Types.Transition | undefined = this.onCreated(state);

        return next;
      }
      case 'retried': {
        const next: Types.Transition | undefined = this.onRetried(state, input);

        return next;
      }
      case 'cancelled': {
        const next: Types.Transition | undefined = this.onCancelled(state);

        return next;
      }
      default: {
        const unhandled: never = input;

        return unhandled;
      }
    }
  }

  private transitionByStation(
    state: Types.PipelineState,
    input: Types.StationInput,
  ): Types.Transition | undefined {
    switch (input.type) {
      case 'run_ended': {
        const next: Types.Transition | undefined = this.onRunEnded(state, input);

        return next;
      }
      case 'gate_decided': {
        const next: Types.Transition | undefined = this.onGateDecided(state, input);

        return next;
      }
      default: {
        const unhandled: never = input;

        return unhandled;
      }
    }
  }

  private transitionByForge(
    state: Types.PipelineState,
    input: Types.ForgeInput,
  ): Types.Transition | undefined {
    switch (input.type) {
      case 'checks_ended': {
        const next: Types.Transition | undefined = this.onChecksEnded(state, input);

        return next;
      }
      case 'parts_ended': {
        const next: Types.Transition | undefined = this.onPartsEnded(state, input);

        return next;
      }
      case 'merged': {
        const next: Types.Transition | undefined = this.onMerged(state);

        return next;
      }
      case 'merge_failed': {
        const next: Types.Transition | undefined = this.onMergeFailed(state);

        return next;
      }
      default: {
        const unhandled: never = input;

        return unhandled;
      }
    }
  }

  private isAgentStation(station: Types.Station): station is Types.AgentStation {
    const runsAgent: boolean = station in Types.STATION_AGENT_TYPES;

    return runsAgent;
  }

  private requestRun(state: Types.PipelineState, station: Types.AgentStation): Types.Transition {
    return {
      state: { ...state, status: 'in_progress', station },
      actions: [{ type: 'request_run', station }],
    };
  }

  private wait(state: Types.PipelineState, gate?: Types.GateKind): Types.Transition {
    const actions: Types.PipelineAction[] = gate ? [{ type: 'open_gate', kind: gate }] : [];

    return { state: { ...state, status: 'waiting' }, actions };
  }

  private end(state: Types.PipelineState, status: Types.TicketStatus): Types.Transition {
    return { state: { ...state, status }, actions: [] };
  }

  private transitionMerge(state: Types.PipelineState): Types.Transition {
    return { state: { ...state, status: 'in_progress' }, actions: [{ type: 'merge' }] };
  }

  // NOTE: what the deploy station does today: a post to Slack, or nothing. The release, the rollout and its monitoring come later
  private deploy(state: Types.PipelineState): Types.Transition {
    const next: Types.Transition = state.postsToSlack ? this.postToSlack(state) : this.done(state);

    return next;
  }

  // NOTE: not a request_run: no agent runs it, so it starts no pod and no budget holds it
  private postToSlack(state: Types.PipelineState): Types.Transition {
    return {
      state: { ...state, status: 'in_progress', station: 'deploy' },
      actions: [{ type: 'post_to_slack' }],
    };
  }

  private isDeploy(station: Types.Station): station is 'deploy' {
    const deploy: boolean = station === 'deploy';

    return deploy;
  }

  private done(state: Types.PipelineState): Types.Transition {
    return { state: { ...state, status: 'done', station: 'deploy' }, actions: [] };
  }

  private cancelAndClosePullRequests(state: Types.PipelineState): Types.Transition {
    return { state: { ...state, status: 'cancelled' }, actions: [{ type: 'close_pull_requests' }] };
  }

  private isInProgress(status: Types.TicketStatus): boolean {
    const inProgress: boolean = status === 'in_progress';

    return inProgress;
  }

  private isWaiting(status: Types.TicketStatus): boolean {
    const waiting: boolean = status === 'waiting';

    return waiting;
  }

  private isReview(station: Types.Station): boolean {
    const review: boolean = station === 'review';

    return review;
  }

  private onCreated(state: Types.PipelineState): Types.Transition | undefined {
    if (!this.isBacklog(state)) return undefined;

    // NOTE: only a plan names the build's repositories, and a task has its epic's; a stored copy's old skip is ignored
    const station: Types.AgentStation = state.hasParent ? 'build' : 'plan';
    const next: Types.Transition = this.requestRun(state, station);

    return next;
  }

  // NOTE: one more run of the station it stopped at; if that one fails too, the ticket stops again.
  // Another review of refused code could merge it with nobody asked, so a person decides instead
  private onRetried(
    state: Types.PipelineState,
    { refused }: Types.RetriedInput,
  ): Types.Transition | undefined {
    const { status, station }: Types.PipelineState = state;
    const hasStopped: boolean = this.isFailed(status) || this.isWaiting(status);

    if (!hasStopped || !this.isAgentStation(station)) return undefined;

    const next: Types.Transition = refused
      ? this.wait(state, 'code_review')
      : this.requestRun(state, station);

    return next;
  }

  // NOTE: a person cancels any ticket that is not done or cancelled already
  private onCancelled(state: Types.PipelineState): Types.Transition | undefined {
    if (this.isClosed(state)) return undefined;

    const next: Types.Transition = this.cancelAndClosePullRequests(state);

    return next;
  }

  private isClosed(ticket: Types.TicketState): boolean {
    const closed: boolean = this.isDone(ticket) || this.isCancelled(ticket);

    return closed;
  }

  private onRunEnded(
    state: Types.PipelineState,
    input: Types.RunEndedInput,
  ): Types.Transition | undefined {
    const { station }: Types.RunEndedInput = input;
    const isCurrentRun: boolean =
      this.isInProgress(state.status) && this.isAtStation(state, station);

    if (!isCurrentRun) return undefined;

    if (this.isDeploy(station)) {
      const next: Types.Transition = this.onPosted(state, input);

      return next;
    }

    if (!this.isAgentStation(station)) return undefined;

    if (!this.isSucceeded(input)) {
      const next: Types.Transition = this.onRunNotSucceeded(state, station, input);

      return next;
    }

    switch (station) {
      case 'plan': {
        const next: Types.Transition = this.onPlanned(state);

        return next;
      }
      // NOTE: stays, with no open run: the sweep reads the checks and sends checks_ended (isChecksPending)
      case 'build':
        return { state, actions: [] };
      case 'review': {
        const next: Types.Transition = this.onReviewed(state, input);

        return next;
      }
      default: {
        const unhandled: never = station;

        return unhandled;
      }
    }
  }

  // NOTE: posted again only when the sweep ended it, not when Slack refused it or may have it; the code is merged, so no failure holds the ticket
  private onPosted(state: Types.PipelineState, input: Types.RunEndedInput): Types.Transition {
    const isLeftOpen: boolean = input.status === 'incomplete';
    const postsAgain: boolean = isLeftOpen && this.canRetry(state, input.failures);
    const next: Types.Transition = postsAgain ? this.deploy(state) : this.done(state);

    return next;
  }

  // NOTE: red checks go back to the build while rounds are left; then, or when they never finish, a person decides, on R0 too
  private onChecksEnded(
    state: Types.PipelineState,
    { result }: Types.ChecksEndedInput,
  ): Types.Transition | undefined {
    if (!this.awaitsChecks(state)) return undefined;

    if (this.isChecksPassed(result)) {
      const next: Types.Transition = state.needsUiCheck
        ? this.wait(state, 'ui_check')
        : this.requestRun(state, 'review');

      return next;
    }

    if (this.isChecksFailed(result) && state.canFixChecks) {
      const next: Types.Transition = this.requestRun(state, 'build');

      return next;
    }

    const next: Types.Transition = this.wait({ ...state, station: 'review' }, 'code_review');

    return next;
  }

  private awaitsChecks({ status, station }: Types.TicketState): boolean {
    const awaits: boolean = this.isInProgress(status) && this.isBuild(station);

    return awaits;
  }

  private isChecksPassed(result: Types.ChecksResult): boolean {
    const passed: boolean = result === 'passed';

    return passed;
  }

  private isChecksFailed(result: Types.ChecksResult): boolean {
    const failed: boolean = result === 'failed';

    return failed;
  }

  // NOTE: a plan with parts waits on every risk, as only a person decides whether to split the ticket
  private onPlanned(state: Types.PipelineState): Types.Transition {
    const { planApproval }: Types.RiskPipeline = state.pipeline;

    if (planApproval || state.proposesParts) {
      const next: Types.Transition = this.wait(state, 'plan_approval');

      return next;
    }

    const next: Types.Transition = this.requestRun(state, 'build');

    return next;
  }

  // NOTE: retries once; then a failed plan fails the ticket and anything else waits for a person
  private onRunNotSucceeded(
    state: Types.PipelineState,
    station: Types.AgentStation,
    { status, failures }: Types.RunEndedInput,
  ): Types.Transition {
    if (this.canRetry(state, failures)) {
      const next: Types.Transition = this.requestRun(state, station);

      return next;
    }

    const planFailed: boolean = this.isPlan(station) && this.isFailed(status);

    if (planFailed) {
      const next: Types.Transition = this.end(state, 'failed');

      return next;
    }

    const next: Types.Transition = this.wait(state);

    return next;
  }

  // NOTE: a person decides, on R0 too, when no rounds are left or the review could not judge every pull request
  private onReviewed(
    state: Types.PipelineState,
    { verdicts = [], unchecked = false, canFixReview = false }: Types.RunEndedInput,
  ): Types.Transition {
    const approved: boolean =
      !isEmpty(verdicts) && verdicts.every((verdict) => this.isApprove(verdict));

    if (!approved) {
      const isFixable: boolean = canFixReview && this.isJudged(verdicts);
      const next: Types.Transition = isFixable
        ? this.requestRun(state, 'build')
        : this.wait(state, 'code_review');

      return next;
    }

    const { codeReview }: Types.RiskPipeline = state.pipeline;

    // NOTE: nothing but an agent looked at code without checks, so a person does, on R0 too
    if (codeReview || unchecked) {
      const next: Types.Transition = this.wait(state, 'code_review');

      return next;
    }

    const next: Types.Transition = this.transitionMerge(state);

    return next;
  }

  private isJudged(verdicts: readonly Types.JudgedVerdict[]): boolean {
    const judged: boolean =
      !isEmpty(verdicts) &&
      verdicts.every((verdict) => this.isApprove(verdict) || isRequestChanges(verdict));

    return judged;
  }

  private onGateDecided(
    state: Types.PipelineState,
    input: Types.GateDecidedInput,
  ): Types.Transition | undefined {
    const isWaitingAtGate: boolean =
      this.isWaiting(state.status) && this.isAtGateStation(state, input.kind);

    if (!isWaitingAtGate) return undefined;

    const next: Types.Transition | undefined = this.moveAfterDecision(state, input);

    return next;
  }

  private moveAfterDecision(
    state: Types.PipelineState,
    { kind, decision, split }: Types.GateDecidedInput,
  ): Types.Transition | undefined {
    switch (kind) {
      case 'plan_approval': {
        const next: Types.Transition | undefined = this.onPlanDecided(state, decision, split);

        return next;
      }
      case 'ui_check': {
        const next: Types.Transition | undefined = this.onUiCheckDecided(state, decision);

        return next;
      }
      case 'code_review': {
        const next: Types.Transition | undefined = this.onCodeReviewDecided(state, decision);

        return next;
      }
      case 'budget': {
        const next: Types.Transition | undefined = this.onBudgetDecided(state, decision);

        return next;
      }
      default: {
        const unhandled: never = kind;

        return unhandled;
      }
    }
  }

  // NOTE: a budget gate waits at the station of the run it holds, so at any
  private isAtGateStation(state: Types.PipelineState, kind: Types.GateKind): boolean {
    if (this.isBudget(kind)) return true;

    const station: Types.Station | undefined = Constants.GATE_STATIONS[kind];
    const atStation: boolean = !!station && this.isAtStation(state, station);

    return atStation;
  }

  private onPlanDecided(
    state: Types.PipelineState,
    decision: Types.GateDecision,
    split: boolean = false,
  ): Types.Transition {
    switch (decision) {
      case 'approved': {
        const next: Types.Transition = split ? this.split(state) : this.requestRun(state, 'build');

        return next;
      }
      case 'changes_requested': {
        const next: Types.Transition = this.requestRun(state, 'plan');

        return next;
      }
      case 'rejected': {
        const next: Types.Transition = this.end(state, 'cancelled');

        return next;
      }
      default: {
        const unhandled: never = decision;

        return unhandled;
      }
    }
  }

  // NOTE: the epic stays in progress at plan, with no run of its own, until its tasks end
  private split(state: Types.PipelineState): Types.Transition {
    return { state: { ...state, status: 'in_progress' }, actions: [{ type: 'create_parts' }] };
  }

  private onPartsEnded(
    state: Types.PipelineState,
    { outcome }: Types.PartsEndedInput,
  ): Types.Transition | undefined {
    const isOpen: boolean = this.isInProgress(state.status) && this.isPlan(state.station);

    if (!isOpen) return undefined;

    switch (outcome) {
      case 'done': {
        const next: Types.Transition = this.deploy(state);

        return next;
      }
      case 'cancelled': {
        const next: Types.Transition = this.end(state, 'cancelled');

        return next;
      }
      default: {
        const unhandled: never = outcome;

        return unhandled;
      }
    }
  }

  private onUiCheckDecided(
    state: Types.PipelineState,
    decision: Types.GateDecision,
  ): Types.Transition {
    switch (decision) {
      case 'approved': {
        const next: Types.Transition = this.requestRun(state, 'review');

        return next;
      }
      case 'changes_requested': {
        const next: Types.Transition = this.requestRun(state, 'build');

        return next;
      }
      case 'rejected': {
        const next: Types.Transition = this.cancelAndClosePullRequests(state);

        return next;
      }
      default: {
        const unhandled: never = decision;

        return unhandled;
      }
    }
  }

  private onCodeReviewDecided(
    state: Types.PipelineState,
    decision: Types.GateDecision,
  ): Types.Transition {
    switch (decision) {
      case 'approved': {
        const next: Types.Transition = this.transitionMerge(state);

        return next;
      }
      case 'changes_requested': {
        const next: Types.Transition = this.requestRun(state, 'build');

        return next;
      }
      case 'rejected': {
        const next: Types.Transition = this.cancelAndClosePullRequests(state);

        return next;
      }
      default: {
        const unhandled: never = decision;

        return unhandled;
      }
    }
  }

  // NOTE: the held run's station is the ticket's; decideGate refuses changes_requested with a 400 first
  private onBudgetDecided(
    state: Types.PipelineState,
    decision: Types.GateDecision,
  ): Types.Transition | undefined {
    const { station }: Types.PipelineState = state;

    if (!this.isAgentStation(station)) return undefined;

    switch (decision) {
      case 'approved': {
        const run: Types.Transition = this.requestRun(state, station);
        const next: Types.Transition = {
          state: run.state,
          actions: [...run.actions, { type: 'raise_cap' }],
        };

        return next;
      }
      case 'rejected': {
        const next: Types.Transition = this.cancelAndClosePullRequests(state);

        return next;
      }
      case 'changes_requested':
        return undefined;
      default: {
        const unhandled: never = decision;

        return unhandled;
      }
    }
  }

  // NOTE: waiting too, and at build during a fix round: a person may merge on GitHub instead of at the gate
  // (also TicketsModel.listMergeable; change both)
  private onMerged(state: Types.PipelineState): Types.Transition | undefined {
    const isAtStation: boolean = this.isReview(state.station) || this.isBuild(state.station);
    const isMergeable: boolean =
      isAtStation && (this.isInProgress(state.status) || this.isWaiting(state.status));

    if (!isMergeable) return undefined;

    const next: Types.Transition = this.deploy(state);

    return next;
  }

  // NOTE: a code_review gate, on R0 too, lets a person retry the merge, reject it or merge by hand
  private onMergeFailed(state: Types.PipelineState): Types.Transition | undefined {
    const isMerging: boolean = this.isReview(state.station) && this.isInProgress(state.status);

    if (!isMerging) return undefined;

    const next: Types.Transition = this.wait(state, 'code_review');

    return next;
  }

  // NOTE: one move of a locked ticket: asks `transition` for the next step and writes its rows
  private async apply(
    model: TicketsModel,
    context: RequestContext,
    ticket: Types.PipelineTicket,
    input: Types.PipelineInput,
    reason?: string,
  ): Promise<Types.Applied> {
    const { state, budget }: Types.BudgetedState = await this.readState(model, ticket);
    const next: Types.Transition | undefined = this.transition(state, input);
    const log: Record<string, unknown> = {
      ...this.logFields(context, ticket),
      reason: reason?.slice(0, Constants.Runs.LOGGED_REASON_LENGTH),
      // NOTE: a ticket past its cap logs its spend and cap, so a held run can be traced
      ...(state.overCap && budget),
    };

    if (!next) {
      const refused: never = this.refuse(log, ticket, state, input);

      return refused;
    }

    // NOTE: a person's cancel and a rejected budget gate: a rejected code_review still cancels, closing the unmerged rest
    if (this.isGuardedCancel(input)) await this.checkNoneMerged(model, ticket);

    const requested: Types.RequestedRun[] = await this.performAll(model, ticket, next);
    const runs: Types.Run[] = [...ticket.runs, ...requested];
    const rank: number = this.rankAfter(ticket, next.state);
    const moved: Types.MovedState = this.toMoved(next.state);
    const rounds: number = this.checksRoundsAfter(ticket, input, next.state);

    if (rounds !== ticket.checks_rounds) await model.setChecksRounds(ticket.id, rounds);

    const updated: Types.Ticket = await model.updateState(ticket.id, moved, runs, rank);

    this.logMove(log, ticket, next);

    return { ticket: updated, requested, actions: next.actions };
  }

  // NOTE: fix rounds count up at build; a new station, or checks that passed, start the count again
  private checksRoundsAfter(
    ticket: Types.PipelineTicket,
    input: Types.PipelineInput,
    state: Types.PipelineState,
  ): number {
    if (!this.isAtStation(state, ticket.station) || this.hasPassedChecks(input)) return 0;

    const rounds: number = ticket.checks_rounds;
    const after: number = this.isChecksEnded(input) ? rounds + 1 : rounds;

    return after;
  }

  private hasPassedChecks(input: Types.PipelineInput): boolean {
    const passed: boolean = this.isChecksEnded(input) && this.isChecksPassed(input.result);

    return passed;
  }

  private isChecksEnded(input: Types.PipelineInput): input is Types.ChecksEndedInput {
    const ended: boolean = input.type === 'checks_ended';

    return ended;
  }

  private toMoved(state: Types.PipelineState): Types.MovedState {
    const {
      pipeline: _pipeline,
      maxAttempts: _maxAttempts,
      overCap: _overCap,
      canFixChecks: _canFixChecks,
      needsUiCheck: _needsUiCheck,
      payers: _payers,
      postsToSlack: _postsToSlack,
      hasParent: _hasParent,
      proposesParts: _proposesParts,
      ...moved
    }: Types.PipelineState = state;

    return moved;
  }

  private isGuardedCancel(input: Types.PipelineInput): boolean {
    const cancel: boolean = this.isCancel(input) || this.isBudgetRejected(input);

    return cancel;
  }

  private isCancel({ type }: Types.PipelineInput): boolean {
    const cancel: boolean = type === 'cancelled';

    return cancel;
  }

  private isBudgetRejected(input: Types.PipelineInput): boolean {
    const rejected: boolean = this.isBudgetDecided(input) && this.isRejected(input.decision);

    return rejected;
  }

  private isRejected(decision: Types.GateDecision): boolean {
    const rejected: boolean = decision === 'rejected';

    return rejected;
  }

  // NOTE: after a merge_failed some may be merged already; a cancel would leave that code on a cancelled ticket
  private async checkNoneMerged(model: TicketsModel, ticket: Types.PipelineTicket): Promise<void> {
    const pulls: PullRequestRow[] = await model.listPullRequests(ticket.id);
    const merged: boolean = pulls.some((pull) => this.isMerged(pull));

    if (merged) {
      throw new ConflictError(
        `Ticket '${ticket.id}' has a merged pull request; it cannot be cancelled`,
      );
    }
  }

  // NOTE: a ticket that changes station lands at the top of its new column
  private rankAfter(ticket: Types.PipelineTicket, state: Types.PipelineState): number {
    const now: number = Date.now();
    const rank: number = this.isAtStation(state, ticket.station) ? ticket.rank : toTopRank(now);

    return rank;
  }

  private async readState(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
  ): Promise<Types.BudgetedState> {
    const budget: Types.TicketBudget | undefined = await this.readBudget(model, ticket);
    const overCap: boolean = this.isOverCap(budget);
    const payers: Types.StationPayers | undefined = await this.choosePayers(model, ticket);
    const needsUiCheck: boolean = await this.readNeedsUiCheck(model, ticket);
    const proposesParts: boolean = await this.readProposesParts(model, ticket);
    const state: Types.PipelineState = this.toState(
      ticket,
      overCap,
      needsUiCheck,
      proposesParts,
      payers,
    );

    const read: Types.BudgetedState = { state, ...(budget && { budget }) };

    return read;
  }

  private async readProposesParts(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
  ): Promise<boolean> {
    if (!this.isPlan(ticket.station)) return false;

    const parts: Types.PlanPart[] = await this.readProposedParts(model, ticket.id);
    const proposesParts: boolean = !isEmpty(parts);

    return proposesParts;
  }

  // NOTE: the one rule for whether a plan has parts: a stored value that does not fit counts as none, so it builds as one
  private async readProposedParts(
    model: TicketsModel,
    ticketId: string,
  ): Promise<Types.PlanPart[]> {
    const [row]: Types.ProposedRow[] = await model.listProposedRows([ticketId]);
    const { data: parts = [] }: ZodSafeParseResult<Types.PlanPart[]> =
      Types.planPartsSchema.safeParse(row?.parts);

    return parts;
  }

  // NOTE: a build with screenshots, unless a person approved them and none was saved since
  private async readNeedsUiCheck(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
  ): Promise<boolean> {
    const { uiCheck }: Types.RiskPipeline = this.pipelineOf(ticket.copy, ticket.risk?.level);

    if (!uiCheck || !this.awaitsChecks(ticket)) return false;

    const artifacts: ArtifactSummary[] = await model.listArtifacts(ticket.id);
    const screenshots: ArtifactSummary[] = artifacts.filter((item) => this.isScreenshot(item));

    if (isEmpty(screenshots)) return false;

    const gates: Types.Gate[] = await model.listGates(ticket.id, 'ui_check');
    const last: Types.Gate | undefined = gates.at(-1);

    if (!last?.decided || !this.isApprovedStatus(last.status)) return true;

    const approved: number = Date.parse(last.decided);
    const hasNew: boolean = screenshots.some(({ created }) => Date.parse(created) > approved);

    return hasNew;
  }

  // NOTE: an image without its screen, size and stage is one a person attached
  private isScreenshot({ type, image }: ArtifactSummary): boolean {
    const screenshot: boolean = type === 'image' && image !== undefined;

    return screenshot;
  }

  // NOTE: undefined while AI plans are off; else always the creator's plan, whoever causes the run
  private async choosePayers(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
  ): Promise<Types.StationPayers | undefined> {
    if (!this.aiCredentialsService.isOn()) return undefined;

    const token: string | undefined = await this.readCreatorToken(
      model,
      ticket.id,
      Constants.AiCredentials.PLAN_PROVIDER,
    );

    const hasToken: boolean = Boolean(token);
    const settings: AgentSettings[] = await model.settings().list();
    const payers: Types.StationPayers = {
      plan: this.choosePayer(ticket, 'plan', hasToken, settings),
      build: this.choosePayer(ticket, 'build', hasToken, settings),
      review: this.choosePayer(ticket, 'review', hasToken, settings),
    };

    return payers;
  }

  // NOTE: undefined without a token forge can read, and for a creator who lost access
  private async readCreatorToken(
    model: TicketsModel,
    ticketId: string,
    provider: AiProvider,
  ): Promise<string | undefined> {
    const sealed: SealedToken | undefined = await model.getCreatorToken(ticketId, provider);

    if (!sealed) return undefined;

    const token: string | undefined = this.aiCredentialsService.open(sealed);

    return token;
  }

  private choosePayer(
    ticket: Types.PipelineTicket,
    station: Types.AgentStation,
    hasToken: boolean,
    settings: AgentSettings[],
  ): Types.StationPayer {
    // NOTE: only the plan can pay then; a run it cannot pay for fails and says why
    if (!hasGateway()) return { paid_by: 'plan' };

    if (!this.isCovered(ticket.copy, station, settings)) return { paid_by: 'gateway' };

    const problem: FallbackReason | undefined = this.findPlanProblem(ticket.runs, station);

    if (problem) return { paid_by: 'gateway', fallback_reason: problem };

    if (!hasToken) return { paid_by: 'gateway', fallback_reason: 'no_token' };

    return { paid_by: 'plan' };
  }

  // NOTE: by the model the run gets, which its instructions resolve the same way
  private isCovered(
    { stations }: Pipeline,
    station: Types.AgentStation,
    settings: AgentSettings[],
  ): boolean {
    const stamped: PipelineStation | undefined = stations.find(({ key }) => key === station);

    if (!stamped) return false;

    const { work }: PipelineStation = this.modelsService.resolveStation(stamped, settings);
    const { model }: PipelineAgent = work;

    if (!model) return false;

    const covered: boolean = Constants.AiCredentials.COVERED_MODEL.test(model);

    return covered;
  }

  // NOTE: the run after one the plan could not pay for uses LiteLLM
  private findPlanProblem(
    runs: Types.Run[],
    station: Types.AgentStation,
  ): FallbackReason | undefined {
    const [latest]: Types.Run[] = runs
      .filter((run) => run.station === station)
      .toSorted((a, b) => b.attempt - a.attempt);

    if (!latest || this.isSucceeded(latest)) return undefined;

    // NOTE: a LiteLLM run's no_token is no problem of the plan: the person may have saved a token since
    if (this.isUnpaid(latest)) return latest.fallback_reason;

    const problem: AiProblem | undefined = this.toProblem(latest.fallback_reason);

    return problem;
  }

  private toProblem(reason?: unknown): AiProblem | undefined {
    const problem: AiProblem | undefined = AI_PROBLEMS.find((known) => known === reason);

    return problem;
  }

  private isUnpaid(run: Types.Run): boolean {
    const isUnpaid: boolean = this.isPaidByPlan(run) && Boolean(run.fallback_reason);

    return isUnpaid;
  }

  private isPaidByPlan({ paid_by }: Partial<Types.StationPayer> = {}): boolean {
    const byPlan: boolean = paid_by === 'plan';

    return byPlan;
  }

  // NOTE: read after this move's run saved its cost; unset BUDGET_TICKET_CAP_USD means no cap, a raised one lifts a lower approved cap
  private async readBudget(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
  ): Promise<Types.TicketBudget | undefined> {
    const step: number | undefined = env.BUDGET_TICKET_CAP_USD;

    if (!isNumber(step)) return undefined;

    const { cost_cap_usd = step }: Types.PipelineTicket = ticket;
    const cap_usd: number = Math.max(cost_cap_usd, step);
    const cost_usd: number = await model.getCost(ticket.id);
    const budget: Types.TicketBudget = { cost_usd, cap_usd };

    return budget;
  }

  private isOverCap(budget?: Types.TicketBudget): boolean {
    const over: boolean = budget !== undefined && budget.cost_usd >= budget.cap_usd;

    return over;
  }

  // NOTE: the gates and retries come from the ticket's own pipeline, not the loaded one
  private toState(
    ticket: Types.PipelineTicket,
    overCap: boolean,
    needsUiCheck: boolean,
    proposesParts: boolean,
    payers?: Types.StationPayers,
  ): Types.PipelineState {
    const { copy: pipeline }: Types.PipelineTicket = ticket;
    const rules: Types.RiskPipeline = this.pipelineOf(pipeline, ticket.risk?.level);
    // NOTE: a ticket stamped before the wording existed has none: a fix run would not know what to fix
    const hasWording: boolean = Boolean(pipeline.tasks?.build?.failed_checks);
    const canFixChecks: boolean = hasWording && ticket.checks_rounds < env.CHECKS_MAX_ROUNDS;
    const state: Types.PipelineState = {
      status: ticket.status,
      station: ticket.station,
      ...(ticket.risk && { risk: ticket.risk.level }),
      pipeline: rules,
      maxAttempts: pipeline.defaults.max_attempts,
      overCap,
      // NOTE: from the settings, not the ticket's copy, so fixing a wrong channel also helps a ticket already merged
      postsToSlack: this.slack !== undefined,
      canFixChecks,
      needsUiCheck,
      hasParent: ticket.parent_id !== undefined,
      proposesParts,
      ...(payers && { payers }),
    };

    return state;
  }

  private refuse(
    log: object,
    ticket: Types.PipelineTicket,
    state: Types.PipelineState,
    input: Types.PipelineInput,
  ): never {
    logger.warn({ ...log, state, input }, 'Refused an input that does not fit');

    throw new ConflictError(
      `Ticket '${ticket.id}' is ${ticket.status} at ${ticket.station}; ${this.refusals[input.type]}`,
    );
  }

  // NOTE: answers the runs the actions requested
  private async performAll(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    { state, actions }: Types.Transition,
  ): Promise<Types.RequestedRun[]> {
    const requested: Types.RequestedRun[] = [];

    // NOTE: sequential on purpose: the rows are written on the transaction's one connection
    for (const action of actions) {
      const run: Types.RequestedRun | undefined = await this.perform(
        model,
        ticket,
        action,
        state.payers,
      );

      if (run) requested.push(run);
    }

    return requested;
  }

  // NOTE: answers the run an action requested, if it requested one
  private async perform(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    action: Types.PipelineAction,
    payers?: Types.StationPayers,
  ): Promise<Types.RequestedRun | undefined> {
    switch (action.type) {
      case 'request_run': {
        if (this.isBuild(action.station)) await model.clearPendingChecks(ticket.id);

        const payer: Types.StationPayer | undefined = payers?.[action.station];
        const run: Types.RequestedRun = await this.createRun(model, ticket, action.station, payer);

        return run;
      }
      case 'post_to_slack': {
        const requested: Types.RequestedRun = await this.startPost(model, ticket);

        return requested;
      }
      case 'open_gate':
      case 'raise_cap':
      case 'create_parts':
        await this.performWithoutRun(model, ticket, action);

        return undefined;
      // NOTE: both call GitHub, so they run after the commit (afterCommit)
      case 'merge':
      case 'close_pull_requests':
        return undefined;
      default: {
        const unhandled: never = action;

        return unhandled;
      }
    }
  }

  private async performWithoutRun(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    action: Types.RunlessAction,
  ): Promise<void> {
    switch (action.type) {
      case 'open_gate':
        await model.createGate(ticket.id, action.kind);

        return;
      case 'raise_cap':
        await this.raiseCap(model, ticket.id);

        return;
      case 'create_parts':
        await this.createParts(model, ticket);

        return;
      default: {
        const unhandled: never = action;

        return unhandled;
      }
    }
  }

  private async createRun(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    station: Types.AgentStation,
    payer?: Types.StationPayer,
  ): Promise<Types.RequestedRun> {
    const { id, key, runs }: Types.PipelineTicket = ticket;
    const attempt: number = this.nextAttempt(runs, station);
    const run: Types.Run = await model.createRun(id, key, station, attempt, payer);
    const requested: Types.RequestedRun = { ...run, station };

    return requested;
  }

  // NOTE: forge's own run: running at once, so the sweep takes one cut short by a crash as timed out and posts again
  private async startPost(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
  ): Promise<Types.RequestedRun> {
    const open: Types.Run | undefined = this.findOpenRun(ticket);
    const merged: Types.RunReport = { status: 'failed', reason: Constants.RunReasons.MERGED };

    // NOTE: a ticket merged by hand mid-run: the database takes one open run of a ticket
    if (open) await this.saveRun(model, ticket, open, merged);

    const station: Types.RunStation = 'deploy';
    const attempt: number = this.nextAttempt(ticket.runs, station);
    const created: Types.Run = await model.createRun(ticket.id, ticket.key, station, attempt);
    const run: Types.Run = await this.saveRun(model, ticket, created, { status: 'running' });
    const requested: Types.RequestedRun = { ...run, station };

    return requested;
  }

  // NOTE: in the transaction of the gate's decision, so an error leaves the gate open and no task
  private async createParts(model: TicketsModel, epic: Types.PipelineTicket): Promise<void> {
    const parts: Types.PlanPart[] = await this.readProposedParts(model, epic.id);
    const artifacts: ArtifactSummary[] = await this.listPartArtifacts(model, epic.id);
    const artifactIds: string[] = artifacts.map(({ id }) => id);
    const taskIds: string[] = [];

    // NOTE: sequential on purpose, as in performAll
    for (const [index, part] of parts.entries()) {
      const number: number = index + 1;
      const { id }: Types.PipelineTicket = await this.createPart(
        model,
        epic,
        part,
        number,
        parts.length,
      );

      taskIds.push(id);
    }

    await model.attachArtifacts(taskIds, artifactIds, epic.user_id);

    for (const [index, { waits_for }] of parts.entries()) {
      const waitsForIds: string[] = waits_for.map((number) => taskIds[number - 1]);

      await model.replaceWaits(taskIds[index], waitsForIds, epic.user_id);
    }
  }

  // NOTE: with the epic's own pipeline copy, so its tasks run by the rules its plan was approved under
  private async createPart(
    model: TicketsModel,
    epic: Types.PipelineTicket,
    part: Types.PlanPart,
    number: number,
    total: number,
  ): Promise<Types.PipelineTicket> {
    const values: Record<string, string> = {
      number: `${number}`,
      total: `${total}`,
      key: epic.key,
    };

    const boundary: string = fill(Constants.Tickets.PART_BOUNDARY, values);
    const input: Types.CreateTicketInput = this.toPartInput(epic, part, boundary);
    const family: Types.NewPart = {
      parent_id: epic.id,
      part_number: number,
      start_by_hand: part.start_by_hand,
    };

    const task: Types.PipelineTicket = await model.create(input, epic.user_id, epic.copy, family);

    return task;
  }

  private toPartInput(
    epic: Types.PipelineTicket,
    { title, description, done, repositories }: Types.PlanPart,
    boundary: string,
  ): Types.CreateTicketInput {
    const { type, origin, risk, tags, priority }: Types.PipelineTicket = epic;
    const { organization, project_id }: Types.PipelineTicket = epic;
    const input: Types.CreateTicketInput = {
      title,
      description: `${boundary}${Constants.Tickets.SECTION_SEPARATOR}${description}`,
      dod: done,
      repositories,
      type,
      origin,
      risk,
      organization,
      tags,
      priority,
      project_id,
    };

    return input;
  }

  // NOTE: the plan that was approved and what is no plan; an older plan would only mislead an agent
  private async listPartArtifacts(model: TicketsModel, epicId: string): Promise<ArtifactSummary[]> {
    const artifacts: ArtifactSummary[] = await model.listArtifacts(epicId);
    const plan: ArtifactSummary | undefined = this.findPlan({ artifacts });
    const passed: ArtifactSummary[] = artifacts.filter(
      (artifact) => !this.isPlanArtifact(artifact) || artifact === plan,
    );

    return passed;
  }

  // NOTE: unset since the gate opened, no cap applies, so there is none to raise
  private async raiseCap(model: TicketsModel, ticketId: string): Promise<void> {
    const step: number | undefined = env.BUDGET_TICKET_CAP_USD;

    if (!isNumber(step)) return;

    await model.raiseCostCap(ticketId, step);
  }

  private nextAttempt(runs: Types.Run[], station: Types.RequestedRun['station']): number {
    const attempts: number[] = runs.filter((run) => run.station === station).map((r) => r.attempt);
    const attempt: number = Math.max(0, ...attempts) + 1;

    return attempt;
  }

  private logMove(log: object, ticket: Types.PipelineTicket, next: Types.Transition): void {
    const { status, station }: Types.PipelineState = next.state;
    const moved: Record<string, unknown> = {
      ...log,
      from: { status: ticket.status, station: ticket.station },
      to: { status, station },
      actions: next.actions,
    };

    const opensGate: boolean = next.actions.some((action) => this.isOpenGateAction(action));
    const failed: boolean = this.isFailed(status);
    const waitsWithoutGate: boolean = this.isWaiting(status) && !opensGate;
    const needsPerson: boolean = failed || waitsWithoutGate;

    if (needsPerson) {
      logger.warn(moved, 'Ticket needs a person');
    } else {
      logger.info(moved, 'Ticket moved');
    }
  }

  // NOTE: callers lock and check the gate first; a gate decided anyway is a conflict
  private async closeGate(
    model: TicketsModel,
    gateId: string,
    input: Types.DecideGateInput,
    decidedBy: string,
  ): Promise<Types.Gate> {
    const gate: Types.Gate | undefined = await model.decideGate(gateId, input, decidedBy);

    if (!gate) throw new ConflictError(`Gate '${gateId}' was already decided`);

    return gate;
  }

  private isDone(ticket: Pick<Types.TicketState, 'status'>): boolean {
    const done: boolean = ticket.status === 'done';

    return done;
  }

  // NOTE: the fields every log line about a ticket carries
  private logFields(context: RequestContext, ticket: Types.LoggedTicket): Types.LogFields {
    const fields: Types.LogFields = { context, ticket_id: ticket.id, ticket_key: ticket.key };

    return fields;
  }

  // NOTE: what forge reads from the run's output: the risk it may raise and, from a plan run, the repositories
  private async checkReport(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    run: Types.Run,
    reported: Types.RunReport,
    log: object,
  ): Promise<Types.CheckedReport> {
    const checked: Types.CheckedReport = await this.checkOutput(model, ticket, run, reported, log);
    const agentRisk: Types.Risk | undefined = this.readRisk(run, checked.report);
    const repositories: string[] | undefined = this.readRepositories(run, checked.report);
    const addedRisk: Types.Risk | undefined = this.addedRepositoryRisk(ticket, repositories);
    const risk: Types.Risk | undefined = this.higherRisk(addedRisk, agentRisk);
    const withOutput: Types.CheckedReport = {
      ...checked,
      ...(risk && { risk }),
      ...(repositories && { repositories }),
    };

    return withOutput;
  }

  // NOTE: a bad output fails the run, its output kept, so the retry rules apply and show why
  private async checkOutput(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    run: Types.Run,
    report: Types.RunReport,
    log: object,
  ): Promise<Types.CheckedReport> {
    if (!this.isSucceeded(report)) return { report };

    switch (run.station) {
      case 'build': {
        const checked: Types.CheckedReport = await this.checkCode(model, ticket, report, log);

        return checked;
      }
      case 'review': {
        const checked: Types.CheckedReport = await this.checkReview(model, ticket, report, log);

        return checked;
      }
      case 'plan': {
        const checked: Types.CheckedReport = this.checkPlan(ticket, report, log);

        return checked;
      }
      case 'intake':
      case 'deploy':
        return { report };
      default: {
        const unhandled: never = run.station;

        return unhandled;
      }
    }
  }

  // NOTE: a plan may name only repositories of the ticket's organization: its App is the only one the next runs get
  private checkPlan(
    ticket: Types.PipelineTicket,
    report: Types.RunReport,
    log: object,
  ): Types.CheckedReport {
    const parsed: ZodSafeParseResult<Types.RepositoriesOutput> =
      Types.repositoriesOutputSchema.safeParse(report.output);

    const repositories: string[] = parsed.success ? parsed.data.result.repositories : [];
    const outside: string[] = this.listOutside(ticket.organization, repositories);

    const failed: Types.CheckedReport = {
      report: this.toFailed(report, Constants.RunReasons.INVALID_PLAN_OUTPUT),
    };

    if (!isEmpty(outside)) {
      logger.warn(
        { ...log, organization: ticket.organization, outside },
        "A succeeded plan run named repositories outside the ticket's organization",
      );

      return failed;
    }

    const problem: Types.PartsProblem | undefined = this.checkParts(report, repositories);

    if (!problem) return { report };

    logger.warn({ ...log, ...problem }, 'A succeeded plan run reported parts it cannot take');

    return failed;
  }

  // NOTE: a plan without the key `parts` is no epic; any value under it is checked, null too
  private checkParts(
    report: Types.RunReport,
    repositories: string[],
  ): Types.PartsProblem | undefined {
    const parsed: ZodSafeParseResult<Types.PartsOutput> = Types.partsOutputSchema.safeParse(
      report.output,
    );

    const reported: unknown = parsed.data?.result.parts;

    if (reported === undefined) return undefined;

    const problem: Types.PartsProblem | undefined = this.findPartsProblem(reported, repositories);

    return problem;
  }

  // NOTE: the first rule the parts break, in the order PartsRule lists them
  private findPartsProblem(
    reported: unknown,
    repositories: string[],
  ): Types.PartsProblem | undefined {
    const miscounted: Types.PartsProblem | undefined = this.findBadCount(reported);

    if (miscounted) return miscounted;

    const parsed: ZodSafeParseResult<Types.PlanPart[]> = Types.planPartsSchema.safeParse(reported);

    if (!parsed.success) {
      const misshapen: Types.PartsProblem = this.toShapeProblem(parsed.error);

      return misshapen;
    }

    const parts: Types.CheckedPart[] = parsed.data.map(({ waits_for, repositories: named }) => ({
      waits_for,
      repositories: this.toNames(named),
    }));

    const planned: Set<string> = this.toNames(repositories);
    const problem: Types.PartsProblem | undefined =
      this.findOutsidePlan(parts, planned) ??
      this.findUnused(parts, planned) ??
      this.findBadWait(parts) ??
      this.findUnordered(parts);

    return problem;
  }

  // NOTE: in lower case and each once, so a list that repeats a name many times costs no more to compare
  private toNames(repositories: string[]): Set<string> {
    const lowered: string[] = repositories.map((repository) => repository.toLowerCase());
    const names: Set<string> = new Set(lowered);

    return names;
  }

  private findBadCount(reported: unknown): Types.PartsProblem | undefined {
    const { MIN_PARTS, MAX_PARTS }: typeof Constants.Tickets = Constants.Tickets;
    const fits: boolean = Array.isArray(reported) && this.isPartsCount(reported.length);

    if (fits) return undefined;

    const detail: string = `not a list of ${MIN_PARTS} to ${MAX_PARTS} parts`;

    return { rule: 'count', detail };
  }

  private isPartsCount(count: number): boolean {
    const { MIN_PARTS, MAX_PARTS }: typeof Constants.Tickets = Constants.Tickets;
    const isPartsCount: boolean = count >= MIN_PARTS && count <= MAX_PARTS;

    return isPartsCount;
  }

  // NOTE: names the field and what is wrong, never its text
  private toShapeProblem({ issues }: ZodError): Types.PartsProblem {
    const [{ path, message }]: ZodError['issues'] = issues;
    const [index, ...field]: PropertyKey[] = path;
    const name: string = field.map(String).join('.');
    const problem: Types.PartsProblem = {
      rule: 'shape',
      part: Number(index) + 1,
      detail: `${name}: ${message}`,
    };

    return problem;
  }

  // NOTE: the detail never has the name, as it is the agent's own text
  private findOutsidePlan(
    parts: Types.CheckedPart[],
    planned: Set<string>,
  ): Types.PartsProblem | undefined {
    const outside: number = parts.findIndex(
      ({ repositories }) => !repositories.isSubsetOf(planned),
    );

    if (!this.isFound(outside)) return undefined;

    const detail: string = 'names a repository that is not in the plan';

    return { rule: 'repository_outside_plan', part: outside + 1, detail };
  }

  private findUnused(
    parts: Types.CheckedPart[],
    planned: Set<string>,
  ): Types.PartsProblem | undefined {
    const named: string[] = parts.flatMap(({ repositories }) => [...repositories]);
    const used: Set<string> = new Set(named);

    if (planned.isSubsetOf(used)) return undefined;

    return { rule: 'repository_unused', detail: 'a repository of the plan is in no part' };
  }

  // NOTE: a part waits only for earlier ones, each named once, so the waits never make a circle
  private findBadWait(parts: Types.CheckedPart[]): Types.PartsProblem | undefined {
    for (const [index, { waits_for }] of parts.entries()) {
      const part: number = index + 1;
      const wrong: number | undefined = waits_for.find(
        (wait, place) => !this.isEarlier(wait, part) || waits_for.indexOf(wait) !== place,
      );

      if (wrong !== undefined) return { rule: 'waits_for', part, detail: `waits for ${wrong}` };
    }

    return undefined;
  }

  private isEarlier(wait: number, part: number): boolean {
    const isEarlier: boolean = Number.isInteger(wait) && wait >= 1 && wait < part;

    return isEarlier;
  }

  // NOTE: two parts that change one repository at once would conflict, so the later waits for the earlier,
  // directly or through others
  private findUnordered(parts: Types.CheckedPart[]): Types.PartsProblem | undefined {
    // NOTE: everything each part waits for; complete in one walk, as a part waits only for earlier ones
    const waited: Set<number>[] = [];

    for (const [index, { waits_for, repositories }] of parts.entries()) {
      const through: number[] = waits_for.flatMap((wait) => [...waited[wait - 1]]);
      const own: Set<number> = new Set([...waits_for, ...through]);
      const earlier: number = parts
        .slice(0, index)
        .findIndex((part, place) => !own.has(place + 1) && this.isShared(part, repositories));

      if (this.isFound(earlier)) {
        const detail: string = `shares a repository with part ${earlier + 1} and does not wait for it`;

        return { rule: 'unordered_repository', part: index + 1, detail };
      }

      waited.push(own);
    }

    return undefined;
  }

  private isFound(index: number): boolean {
    const isFound: boolean = index >= 0;

    return isFound;
  }

  private isShared(part: Types.CheckedPart, repositories: Set<string>): boolean {
    const shared: boolean = !part.repositories.isDisjointFrom(repositories);

    return shared;
  }

  // NOTE: the repositories another owner has; owners compare in lower case, as GitHub's do
  private listOutside(organization: string, repositories: string[] = []): string[] {
    const outside: string[] = repositories.filter((repo) => ownerOf(repo) !== organization);

    return outside;
  }

  // NOTE: a ticket's repositories are all its organization's: one run gets the token of one App
  private checkRepositories(organization: string, repositories?: string[]): void {
    const outside: string[] = this.listOutside(organization, repositories);

    if (isEmpty(outside)) return;

    const names: string = outside.join(Constants.ADDED_REPOSITORY_SEPARATOR);

    throw new BadRequestError(
      `The ticket belongs to the organization '${organization}', so it cannot take a repository of another: ${names}`,
    );
  }

  // NOTE: the organization a new ticket names, or the default one; only one forge has a GitHub App for
  private toOrganization({ organization }: Types.CreateTicketInput): string {
    const login: string = toLogin(organization ?? this.github.defaultOrganization);

    if (!this.github.has(login))
      throw new BadRequestError(
        `'${organization}' is not an organization forge is connected to: ${this.github.describe()}`,
      );

    return login;
  }

  // NOTE: R0 merges with no person, so a plan may not take it past the repositories it was sent with
  private addedRepositoryRisk(
    ticket: Types.PipelineTicket,
    repositories: string[] = [],
  ): Types.Risk | undefined {
    const sent: Set<string> = this.repositoriesOf(ticket);
    const added: string[] = repositories.filter((repo) => !sent.has(repo.toLowerCase()));
    const widens: boolean = this.isR0(ticket) && !isEmpty(ticket.repositories) && !isEmpty(added);

    if (!widens) return undefined;

    const names: string = added.join(Constants.ADDED_REPOSITORY_SEPARATOR);
    const reason: string = `raised by forge: the plan changes ${names}, which the ticket was not sent with`;
    const level: Types.RiskLevel = this.reviewedLevel(ticket.copy);
    const risk: Types.Risk = { level, reason: reason.slice(0, Constants.Runs.MAX_REASON_LENGTH) };

    return risk;
  }

  // NOTE: the lowest level whose gates in the ticket's copy put a person's code_review before the merge
  private reviewedLevel(copy: Pipeline): Types.RiskLevel {
    const reviewed: Types.RiskLevel | undefined = Types.RISK_LEVELS.find((level) =>
      this.hasCodeReview(copy.risks[level].gates),
    );
    const level: Types.RiskLevel = reviewed ?? Constants.UNSET_RISK;

    return level;
  }

  private isR0({ risk }: Types.PipelineTicket): boolean {
    const r0: boolean = risk?.level === 'R0';

    return r0;
  }

  private async checkCode(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    report: Types.RunReport,
    log: object,
  ): Promise<Types.CheckedReport> {
    const pullRequests: Types.ReportedPullRequest[] = this.readPullRequests(report) ?? [];
    const problem: string | undefined = await this.findCodeProblem(model, ticket, pullRequests);

    if (!problem) return { report, pullRequests };

    logger.warn({ ...log, problem }, 'A succeeded build run reported pull requests it cannot take');

    const failed: Types.CheckedReport = {
      report: this.toFailed(report, Constants.RunReasons.INVALID_CODE_OUTPUT),
    };

    return failed;
  }

  // NOTE: undefined when the output is not a build run's
  private readPullRequests(report: Types.RunReport): Types.ReportedPullRequest[] | undefined {
    const parsed: ZodSafeParseResult<Types.CodeOutput> = Types.codeOutputSchema.safeParse(
      report.output,
    );
    const pullRequests: Types.ReportedPullRequest[] | undefined = parsed.success
      ? parsed.data.result.pull_requests
      : undefined;

    return pullRequests;
  }

  // NOTE: one verdict per pull request: an unmerged one the review left out counts as missing
  private async checkReview(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    report: Types.RunReport,
    log: object,
  ): Promise<Types.CheckedReport> {
    const reviews: Types.PullRequestReview[] = this.readOutputReviews(report.output);

    if (isEmpty(reviews)) {
      logger.warn(log, 'A succeeded review run has no verdicts; recording it as failed');

      const failed: Types.CheckedReport = {
        report: this.toFailed(report, Constants.RunReasons.INVALID_REVIEW_OUTPUT),
      };

      return failed;
    }

    const pulls: PullRequestRow[] = await model.listPullRequests(ticket.id);
    const verdicts: Types.JudgedVerdict[] = this.toVerdicts(reviews, pulls);
    const checked: Types.CheckedReport = { report, verdicts };

    this.logLeftOut(reviews, pulls, log);

    return checked;
  }

  // NOTE: none when the output is not a review run's
  private readOutputReviews(output: Types.RunOutcome['output']): Types.PullRequestReview[] {
    const parsed: ZodSafeParseResult<Types.ReviewOutput> =
      Types.reviewOutputSchema.safeParse(output);

    const reviews: Types.PullRequestReview[] = parsed.success ? parsed.data.result.reviews : [];

    return reviews;
  }

  // NOTE: the review after a fix run is not given those merged before it, so they need no verdict
  private toVerdicts(
    reviews: Types.PullRequestReview[],
    pulls: PullRequestRow[],
  ): Types.JudgedVerdict[] {
    const verdicts: Types.JudgedVerdict[] = pulls
      .filter((pull) => !this.isMerged(pull) || this.isReviewed(reviews, pull))
      .map((pull) => this.verdictOf(reviews, pull));

    return verdicts;
  }

  private logLeftOut(
    reviews: Types.PullRequestReview[],
    pulls: PullRequestRow[],
    log: object,
  ): void {
    const leftOut: PullRequestRow[] = this.toUnmerged(pulls).filter(
      (pull) => !this.isReviewed(reviews, pull),
    );

    for (const { repository, number } of leftOut)
      logger.info(
        { ...log, repo: repository, number },
        'The review left out a pull request of the run; a person decides',
      );
  }

  private isReviewed(reviews: Types.PullRequestReview[], pull: PullRequestRow): boolean {
    const reviewed: boolean = reviews.some((review) => isSamePullRequest(review, pull));

    return reviewed;
  }

  private verdictOf(reviews: Types.PullRequestReview[], pull: PullRequestRow): Types.JudgedVerdict {
    const given: Types.ReviewVerdict[] = reviews
      .filter((review) => isSamePullRequest(review, pull))
      .map(({ verdict }) => verdict);

    if (isEmpty(given)) return Constants.MISSING_REVIEW_VERDICT;

    const worst: Types.ReviewVerdict = given.reduce((kept, verdict) =>
      this.isWorse(verdict, kept) ? verdict : kept,
    );

    return worst;
  }

  private isWorse(verdict: Types.ReviewVerdict, than: Types.ReviewVerdict): boolean {
    const worse: boolean =
      Constants.REVIEW_VERDICT_RANKS[verdict] > Constants.REVIEW_VERDICT_RANKS[than];

    return worse;
  }

  // NOTE: why a build run's pull requests cannot be taken, or undefined when they can
  private async findCodeProblem(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    pulls: Types.ReportedPullRequest[],
  ): Promise<string | undefined> {
    const listed: string | undefined = this.findListProblem(ticket, pulls);

    if (listed) return listed;

    const held: PullRequestRow[] = await model.listHeldByLiveTickets(ticket.id, pulls);

    if (!isEmpty(held)) return Constants.CodeOutputProblems.HELD_BY_LIVE_TICKET;

    return undefined;
  }

  // NOTE: at least one, each in one of the ticket's repositories, none twice; repos case-insensitive
  private findListProblem(
    ticket: Types.PipelineTicket,
    pulls: Types.ReportedPullRequest[],
  ): string | undefined {
    const repositories: Set<string> = this.repositoriesOf(ticket);
    const keys: Set<string> = new Set(pulls.map((pull) => this.toPullKey(pull).toLowerCase()));

    if (isEmpty(pulls)) return Constants.CodeOutputProblems.NO_PULL_REQUESTS;

    if (!pulls.every(({ repository }) => repositories.has(repository.toLowerCase())))
      return Constants.CodeOutputProblems.OUTSIDE_REPOSITORIES;

    if (keys.size < pulls.length) return Constants.CodeOutputProblems.DUPLICATE;

    return undefined;
  }

  // NOTE: lower-cased, as GitHub compares repos; only its organization's, as a ticket saved before it had one may list another's
  private repositoriesOf({ organization, repositories }: Types.PipelineTicket): Set<string> {
    const own: string[] = repositories.filter((repo) => ownerOf(repo) === organization);
    const names: Set<string> = new Set(own.map((repo) => repo.toLowerCase()));

    return names;
  }

  // NOTE: optional: a missing risk is ignored and never fails the run
  private readRisk(run: Types.Run, report: Types.RunReport): Types.Risk | undefined {
    if (!this.isSucceeded(report) || !this.isAgentStation(run.station)) return undefined;

    const parsed: ZodSafeParseResult<Types.RiskOutput> = Types.riskOutputSchema.safeParse(
      report.output,
    );

    if (!parsed.success) return undefined;

    const reported: Types.RiskOutput['result']['risk'] = parsed.data.result.risk;
    const reason: string = `raised by the ${Types.STATION_AGENT_TYPES[run.station]} agent: ${reported.reason}`;
    const risk: Types.Risk = {
      level: reported.level,
      reason: reason.slice(0, Constants.Runs.MAX_REASON_LENGTH),
    };

    return risk;
  }

  // NOTE: only the plan run decides the repositories; one that reports none leaves them as they are
  private readRepositories(run: Types.Run, report: Types.RunReport): string[] | undefined {
    if (!this.isSucceeded(report) || !this.isPlan(run.station)) return undefined;

    const parsed: ZodSafeParseResult<Types.RepositoriesOutput> =
      Types.repositoriesOutputSchema.safeParse(report.output);

    const repositories: string[] | undefined = parsed.success
      ? parsed.data.result.repositories
      : undefined;

    return repositories;
  }

  private toFailed(report: Types.RunReport, reason: string): Types.RunReport {
    const failed: Types.RunReport = { ...report, status: 'failed', reason };

    return failed;
  }

  private isSucceeded({ status }: Pick<Types.Run, 'status'>): boolean {
    const succeeded: boolean = status === 'succeeded';

    return succeeded;
  }

  // NOTE: squash-merges each one not merged yet that its approval was for; one that fails keeps GitHub's error as
  // merge_error
  private async pullRequestsMerge(log: object, ticketId: string): Promise<boolean> {
    const ticket: Types.Ticket | undefined = await this.ticketsModel.getById(ticketId);

    // NOTE: another merge ended first: what it left waits for a decision, and must not merge without one
    if (!ticket || !this.isStillMerging(ticket)) return false;

    const pulls: PullRequestRow[] = await this.ticketsModel.listPullRequests(ticketId);
    const named: Types.PullRequestKey[] | undefined = this.findChosen(ticket);
    const chosen: PullRequestRow[] = this.toChosen(pulls, named);

    // NOTE: another ticket's run reported them all since: nothing is merged, so a person decides
    if (isEmpty(chosen)) {
      logger.error({ ...log, chosen: named }, 'The ticket has no pull requests left to merge');

      return false;
    }

    const left: PullRequestRow[] = this.toUnmerged(chosen);
    const unmerged: PullRequestRow[] = await this.recordMerged(log, left);
    const checked: Types.CheckedPullRequest[] | undefined = await this.checkAll(log, unmerged);

    if (!checked) return false;

    const allMerged: boolean = await this.mergeChecked(log, checked);

    return allMerged;
  }

  // NOTE: the ticket's row is read before its gates, so a merge that ends in between shows only as an open gate
  private isStillMerging(ticket: Types.Ticket): boolean {
    const isMerging: boolean = this.isMergePending(ticket) && !ticket.gate;

    return isMerging;
  }

  private async mergeChecked(log: object, checked: Types.CheckedPullRequest[]): Promise<boolean> {
    const merged: boolean[] = [];

    // NOTE: sequential, so a slow GitHub sees one call of forge's at a time
    for (const { pull, checks } of checked) {
      const mergedOne: boolean = await this.mergeOne(log, pull, checks.sha);

      merged.push(mergedOne);
    }

    const allMerged: boolean = merged.every(Boolean);

    return allMerged;
  }

  // NOTE: the pull requests the ticket's last approval was for; undefined for all of them. A run requested since means
  // that this merge does not come from that approval
  private findChosen({ gates, runs }: Types.Ticket): Types.PullRequestKey[] | undefined {
    const gate: Types.Gate | undefined = gates.at(-1);

    if (!gate?.decided || !this.isCodeReview(gate) || !this.isApprovedStatus(gate.status))
      return undefined;

    const decided: number = Date.parse(gate.decided);
    const hasRunSince: boolean = runs.some(({ created }) => Date.parse(created) >= decided);
    const chosen: Types.PullRequestKey[] | undefined = hasRunSince ? undefined : gate.pull_requests;

    return chosen;
  }

  private toChosen(pulls: PullRequestRow[], chosen?: Types.PullRequestKey[]): PullRequestRow[] {
    const picked: PullRequestRow[] = pulls.filter((pull) => this.isChosen(pull, chosen));

    return picked;
  }

  // NOTE: none named means all of them
  private isChosen(pull: PullRequestRow, chosen?: Types.PullRequestKey[]): boolean {
    const isNamed: boolean = !chosen || chosen.some((key) => isSamePullRequest(key, pull));

    return isNamed;
  }

  // NOTE: those left to merge. First, so one a person merged is recorded whatever its checks or the others say
  private async recordMerged(log: object, pulls: PullRequestRow[]): Promise<PullRequestRow[]> {
    const left: PullRequestRow[] = [];

    for (const pull of pulls) {
      const merged: boolean = await this.isMergedOnGitHub(log, pull);

      if (merged) await this.ticketsModel.setMerged(pull.id);
      else left.push(pull);
    }

    return left;
  }

  // NOTE: all are read before the first is merged, so a red one never leaves half of a change merged; undefined when one is not ready
  private async checkAll(
    log: object,
    pulls: PullRequestRow[],
  ): Promise<Types.CheckedPullRequest[] | undefined> {
    const checked: Types.CheckedPullRequest[] = [];

    for (const pull of pulls) {
      const checks: PullRequestChecks | undefined = await this.checkOne(log, pull);

      if (checks) checked.push({ pull, checks });
    }

    const ready: Types.CheckedPullRequest[] | undefined =
      checked.length === pulls.length ? checked : undefined;

    return ready;
  }

  // NOTE: undefined for one that may not be merged, with the reason saved
  private async checkOne(
    log: object,
    pull: PullRequestRow,
  ): Promise<PullRequestChecks | undefined> {
    const { id, repository, number }: PullRequestRow = pull;
    const pullLog: object = { ...log, repo: repository, number };
    const checks: Types.ChecksForMerge | undefined = await this.readForMerge(pullLog, pull);

    if (!checks) return undefined;

    const refusal: string | undefined = checks.draft
      ? Constants.MergeRefusals.DRAFT
      : this.findChecksRefusal(pull, checks);

    if (!refusal) {
      await this.ticketsModel.setChecks(id, checks);

      return checks;
    }

    logger.warn(
      { ...pullLog, error: refusal },
      'Did not merge a pull request whose checks did not pass',
    );
    await this.ticketsModel.setChecks(id, checks, refusal);

    return undefined;
  }

  // NOTE: undefined when GitHub cannot be read, with its error saved: nothing is merged on a guess
  private async readForMerge(
    log: object,
    pull: PullRequestRow,
  ): Promise<Types.ChecksForMerge | undefined> {
    const { id, repository, number }: PullRequestRow = pull;

    try {
      const checks: PullRequestChecks = await this.github
        .of(repository)
        .getChecks(repository, number);
      // NOTE: a person made it a draft again, or it never waited for its checks
      const draft: boolean = await this.markReady(pull, checks);
      const objection: string | undefined = await this.findReviewRefusal(pull);
      const read: Types.ChecksForMerge = { ...checks, draft, objection };

      return read;
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ ...log, error }, 'Failed to read the checks of a pull request to merge');
      await this.ticketsModel.setMergeError(id, error);

      return undefined;
    }
  }

  // NOTE: read for every merge: a person may ask for changes while no gate is open, or once it was approved
  private async findReviewRefusal(pull: PullRequestRow): Promise<string | undefined> {
    const { ticket_id, repository, number, approved_sha }: PullRequestRow = pull;
    const answering: Types.Gate[] = await this.listAnswering(ticket_id);
    const answered: number = this.toAnswered(answering, pull);
    const read: PullRequestReviews = await this.github
      .of(repository)
      .getReviews(repository, number);

    const isOpenRequest: boolean = read.reviews.some((review) => this.isUnmet(review, answered));

    if (isOpenRequest) return Constants.MergeRefusals.CHANGES_REQUESTED;

    if (this.isConflicting(read)) {
      const conflict: string = `${Constants.MergeRefusals.CONFLICT}${read.base}`;

      return conflict;
    }

    if (approved_sha && !this.isApprovedOnGitHub(read))
      return Constants.MergeRefusals.APPROVAL_WITHDRAWN;

    return undefined;
  }

  private isConflicting({ mergeable }: PullRequestReviews): boolean {
    const conflicting: boolean = mergeable === 'CONFLICTING';

    return conflicting;
  }

  // NOTE: the decisions that deal with requests for changes on GitHub: a fix run got them, or a person approved in forge
  // despite them. Changes asked for in forge do not count, as that fix run got only what was written there
  private async listAnswering(ticketId: string): Promise<Types.Gate[]> {
    const fixed: Types.Gate[] = await this.ticketsModel.listGates(
      ticketId,
      'code_review',
      'changes_requested',
    );

    const approved: Types.Gate[] = await this.ticketsModel.listGates(
      ticketId,
      'code_review',
      'approved',
    );

    const answering: Types.Gate[] = [
      ...fixed.filter((gate) => this.isDecidedOnGitHub(gate)),
      ...approved.filter((gate) => !this.isDecidedOnGitHub(gate)),
    ];

    return answering;
  }

  // NOTE: until when a pull request's requests for changes are dealt with; an approval counts only for those it was for
  private toAnswered(answering: Types.Gate[], pull: PullRequestRow): number {
    const times: number[] = answering
      .filter(({ pull_requests }) => this.isChosen(pull, pull_requests))
      .map(({ decided }) => (decided ? Date.parse(decided) : 0));

    const answered: number = Math.max(0, ...times);

    return answered;
  }

  private isDecidedOnGitHub({ decided_by }: Types.Gate): boolean {
    const onGitHub: boolean = Boolean(decided_by?.startsWith(Constants.GitHub.PROVIDER));

    return onGitHub;
  }

  // NOTE: whatever commit it was of: one pushed since does not answer it
  private isUnmet(review: PullRequestReview, answered: number): boolean {
    const unmet: boolean = this.asksForChanges(review) && review.submitted > answered;

    return unmet;
  }

  // NOTE: none is let through only when forge knew it before, so a person approved that. Else it may be a commit
  // pushed since, whose checks GitHub has not started
  private findChecksRefusal(
    { checks_status, approved_sha }: PullRequestRow,
    { sha, state, status, failed, objection }: Types.ChecksForMerge,
  ): string | undefined {
    if (state === Constants.GitHub.PULL_CLOSED) return Constants.MergeRefusals.CLOSED;

    if (approved_sha && approved_sha !== sha) return Constants.MergeRefusals.APPROVED_OTHER_COMMIT;

    if (objection) return objection;

    switch (status) {
      case 'pending':
        return Constants.MergeRefusals.CHECKS_PENDING;
      case 'failed': {
        const names: string = failed
          .map(({ name }) => name)
          .join(Constants.MergeRefusals.CHECK_SEPARATOR);

        const refusal: string = `${Constants.MergeRefusals.CHECKS_FAILED}${names}`;

        return refusal;
      }
      case 'none':
        return checks_status === 'none' ? undefined : Constants.MergeRefusals.CHECKS_MISSING;
      case 'passed':
        return undefined;
      default: {
        const unhandled: never = status;

        return unhandled;
      }
    }
  }

  // NOTE: best effort: a pull request that fails to close is logged and left open
  private async pullRequestsClose(log: object, ticketId: string): Promise<void> {
    const unmerged: PullRequestRow[] = await this.listUnmerged(ticketId);

    for (const pull of unmerged) {
      await this.closeOwned(log, pull);
    }
  }

  private async listUnmerged(ticketId: string): Promise<PullRequestRow[]> {
    const pulls: PullRequestRow[] = await this.ticketsModel.listPullRequests(ticketId);
    const unmerged: PullRequestRow[] = this.toUnmerged(pulls);

    return unmerged;
  }

  private toUnmerged(pulls: PullRequestRow[]): PullRequestRow[] {
    const unmerged: PullRequestRow[] = pulls.filter((pull) => !this.isMerged(pull));

    return unmerged;
  }

  private async mergeOne(log: object, pull: PullRequestRow, sha: string): Promise<boolean> {
    try {
      await this.squashMerge(pull, sha);
    } catch (err) {
      const merged: boolean = await this.recordFailure(log, pull, err);

      return merged;
    }

    await this.ticketsModel.setMerged(pull.id);

    return true;
  }

  // NOTE: read first: one already merged on GitHub is only recorded
  private async squashMerge({ repository, number }: PullRequestRow, sha: string): Promise<void> {
    const github: GitHubClient = this.github.of(repository);
    const remote: GitHubPullRequest = await github.getPullRequest(repository, number);

    if (remote.merged) return;

    await this.checkMergeable(remote);

    await github.squashMerge(repository, number, remote.title, sha);
  }

  // NOTE: an agent may report any number in the ticket's repositories; forge merges only its own
  private async checkMergeable(remote: GitHubPullRequest): Promise<void> {
    const refusal: string | undefined = await this.findPullRefusal(remote);

    if (refusal) throw new Error(refusal);
  }

  // NOTE: by the App of the repository's own organization: each has its own bot
  private async findPullRefusal(remote: GitHubPullRequest): Promise<string | undefined> {
    const botLogin: string = await this.github.of(remote.base.repo.full_name).getBotLogin();
    const refusal: string | undefined = this.findRefusal(remote, botLogin);

    return refusal;
  }

  // NOTE: another replica or a person may have merged it first, so it counts as merged if it is now
  private async recordFailure(log: object, pull: PullRequestRow, err: unknown): Promise<boolean> {
    const { id, repository, number }: PullRequestRow = pull;
    const merged: boolean = await this.isMergedOnGitHub(log, pull);

    if (merged) {
      await this.ticketsModel.setMerged(id);

      return merged;
    }

    const error: string = toGitHubError(err);

    logger.warn({ ...log, repo: repository, number, error }, 'Failed to merge a pull request');
    await this.ticketsModel.setMergeError(id, error);

    return merged;
  }

  private async isMergedOnGitHub(log: object, pull: PullRequestRow): Promise<boolean> {
    const found: GitHubPullRequest | undefined = await this.findMerged(log, pull);
    const merged: boolean = Boolean(found);

    return merged;
  }

  // NOTE: undefined for one that is not merged; a read that fails counts as not merged
  private async findMerged(
    log: object,
    { repository, number }: PullRequestRow,
  ): Promise<GitHubPullRequest | undefined> {
    try {
      const remote: GitHubPullRequest = await this.github
        .of(repository)
        .getPullRequest(repository, number);

      const found: GitHubPullRequest | undefined = remote.merged ? remote : undefined;

      return found;
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn(
        { ...log, repo: repository, number, error },
        'Failed to read whether a pull request merged',
      );

      return undefined;
    }
  }

  // NOTE: undefined too for one that is not the build's work: an agent may report any number, and one that merged
  // before must not finish the ticket with nothing reviewed
  private async findHandMerge(
    log: object,
    pull: PullRequestRow,
  ): Promise<Types.MergedPullRequest | undefined> {
    const remote: GitHubPullRequest | undefined = await this.findMerged(log, pull);

    if (!remote) return undefined;

    const ofBuild: boolean = await this.isOfBuild(pull, remote);

    if (!ofBuild) return undefined;

    const merged: Types.MergedPullRequest = {
      repository: pull.repository,
      number: pull.number,
      merged_by: remote.merged_by?.login ?? null,
    };

    return merged;
  }

  // NOTE: opened by the App and merged after the build that reported it was requested
  private async isOfBuild(
    { repository, run_id }: PullRequestRow,
    remote: GitHubPullRequest,
  ): Promise<boolean> {
    const requested: number | undefined = await this.ticketsModel.getRunCreated(run_id);
    const botLogin: string = await this.github.of(repository).getBotLogin();
    const ofBuild: boolean =
      this.isOpenedBy(remote, botLogin) && this.isMergedAfter(remote, requested);

    return ofBuild;
  }

  private isMergedAfter({ merged_at }: GitHubPullRequest, time?: number): boolean {
    if (!merged_at || !time) return false;

    const after: boolean = Date.parse(merged_at) > time;

    return after;
  }

  // NOTE: a late close is never retried, so its failure is logged at error: someone closes it by hand
  private async closeOne(
    log: object,
    { repository, number }: Types.PullRequestKey,
    level: 'warn' | 'error' = 'warn',
  ): Promise<void> {
    try {
      await this.github.of(repository).closePullRequest(repository, number);
    } catch (err) {
      const error: string = toGitHubError(err);

      logger[level]({ ...log, repo: repository, number, error }, 'Failed to close a pull request');
    }
  }

  // NOTE: why forge will not merge it, or undefined: it must be open, from its own repo, by the App
  private findRefusal(remote: GitHubPullRequest, botLogin: string): string | undefined {
    if (remote.merged) return Constants.MergeRefusals.MERGED;

    if (!this.isOpen(remote)) return Constants.MergeRefusals.CLOSED;

    if (!this.isFromBaseRepo(remote)) return Constants.MergeRefusals.FORK;

    if (!this.isOpenedBy(remote, botLogin)) return Constants.MergeRefusals.NOT_THE_APP;

    return undefined;
  }

  private isOpen({ state }: GitHubPullRequest): boolean {
    const open: boolean = state === Constants.GitHub.STATE.OPEN;

    return open;
  }

  // NOTE: a head repo that was deleted is null, so it counts as a fork
  private isFromBaseRepo({ head, base }: GitHubPullRequest): boolean {
    const headRepo: string | undefined = head.repo?.full_name.toLowerCase();
    const baseRepo: string = base.repo.full_name.toLowerCase();
    const same: boolean = headRepo === baseRepo;

    return same;
  }

  private isOpenedBy({ user }: GitHubPullRequest, botLogin: string): boolean {
    const author: string | undefined = user?.login.toLowerCase();
    const opened: boolean = author === botLogin.toLowerCase();

    return opened;
  }

  private isMerged(pull: PullRequestRow): boolean {
    const merged: boolean = pull.merged !== null;

    return merged;
  }

  // NOTE: what a move calls out to, once its transaction has committed
  private async afterCommit(context: RequestContext, applied: Types.Applied): Promise<void> {
    const { ticket, actions, requested }: Types.Applied = applied;

    await this.publish(context, applied);

    if (actions.some((action) => this.isMerge(action))) await this.merge(context, ticket);

    if (actions.some((action) => this.isClose(action)))
      await this.closePullRequests(context, ticket);

    for (const run of requested) {
      if (this.isDeploy(run.station)) this.startPosting(context, ticket, run);
    }

    await this.continueEpic(context, applied);
  }

  // NOTE: the one hook for every way a task ends, and for a split; a sweep repeats what this could not do
  private async continueEpic(
    context: RequestContext,
    { ticket, actions }: Types.Applied,
  ): Promise<void> {
    const isSplit: boolean = actions.some((action) => this.isCreateParts(action));

    if (isSplit) await this.startParts(context, ticket.id);

    if (this.isClosed(ticket) && ticket.parent) await this.startParts(context, ticket.parent.id);
  }

  // NOTE: never throws, as the move that led here is saved and answers as usual
  private async startParts(context: RequestContext, parentId: string): Promise<void> {
    try {
      await this.moveParts(context, parentId);
    } catch (err) {
      logger.error(
        { context, ticket_id: parentId, err: toLoggable(err) },
        'Failed to start the tasks of an epic, the next sweep tries again',
      );
    }
  }

  private async moveParts(context: RequestContext, parentId: string): Promise<void> {
    const moves: Types.Applied[] = await this.startReadyParts(context, parentId);

    for (const applied of moves) await this.afterCommit(context, applied);
  }

  // NOTE: the epic's lock first, waited for, so of two tasks that finish together the second sees both; never the reverse
  private async startReadyParts(
    context: RequestContext,
    parentId: string,
  ): Promise<Types.Applied[]> {
    const moves: Types.Applied[] = await this.ticketsModel.transaction(async (model) => {
      const epic: Types.PipelineTicket | undefined = await model.getByIdForUpdate(parentId, false);

      if (!epic || !this.isPartsPending(epic)) return [];

      const parts: Types.PartRow[] = await model.listParts([parentId]);

      if (isEmpty(parts)) return [];

      const applied: Types.Applied[] = await this.applyToParts(model, context, epic, parts);

      return applied;
    });

    return moves;
  }

  // NOTE: a paused epic still ends, as pausing only holds back starts
  private async applyToParts(
    model: TicketsModel,
    context: RequestContext,
    epic: Types.PipelineTicket,
    parts: Types.PartRow[],
  ): Promise<Types.Applied[]> {
    if (parts.every((part) => this.isClosed(part))) {
      const outcome: Types.PartsEndedInput['outcome'] = parts.some((part) => this.isDone(part))
        ? 'done'
        : 'cancelled';

      const ended: Types.PartsEndedInput = { type: 'parts_ended', outcome };
      const applied: Types.Applied = await this.apply(model, context, epic, ended);

      return [applied];
    }

    const ready: Types.PartRow[] = parts.filter((part) => this.isPartReady(part));
    const started: Types.Applied[] = [];

    // NOTE: sequential on purpose, as in performAll
    for (const { id } of ready) {
      const applied: Types.Applied | undefined = await this.startPart(model, context, id);

      if (applied) started.push(applied);
    }

    return started;
  }

  private isPartReady(part: Types.PartRow): boolean {
    const isHeld: boolean = part.parts_paused || part.start_by_hand;
    const isReady: boolean =
      !isHeld && this.isBacklog(part) && part.waits.every((wait) => this.isDone(wait));

    return isReady;
  }

  // NOTE: checked again under the task's lock, as a person may have edited it; a held one is left to the next sweep
  private async startPart(
    model: TicketsModel,
    context: RequestContext,
    partId: string,
  ): Promise<Types.Applied | undefined> {
    const part: Types.PipelineTicket | undefined = await model.getByIdForUpdate(partId, true);

    if (!part || !this.isBacklog(part)) return undefined;

    const waitsFor: Types.LinkedTicket[] = await model.listWaitsFor(partId);

    if (!waitsFor.every((ticket) => this.isDone(ticket))) return undefined;

    const applied: Types.Applied = await this.apply(model, context, part, { type: 'created' });

    return applied;
  }

  // NOTE: a split epic whose tasks have not all ended (also TicketsModel.listOpenParents; change both)
  private isPartsPending(epic: Types.PipelineTicket): boolean {
    const pending: boolean =
      this.isInProgress(epic.status) && this.isPlan(epic.station) && !this.hasOpenRun(epic);

    return pending;
  }

  // NOTE: not awaited, so whoever approved the merge does not wait for Slack; close() waits for it
  private startPosting(
    context: RequestContext,
    ticket: Types.Ticket,
    run: Types.RequestedRun,
  ): void {
    const posting: Promise<void> = this.post(context, ticket, run).finally(() => {
      this.posting.delete(posting);
    });

    this.posting.add(posting);
  }

  // NOTE: a post Slack was down for, or forge could not save, leaves its run open: the sweep posts it again
  private async post(
    context: RequestContext,
    ticket: Types.Ticket,
    run: Types.RequestedRun,
  ): Promise<void> {
    const log: object = { ...this.logFields(context, ticket), run_id: run.id };

    try {
      const report: Types.RunReport | undefined = await this.sendToSlack(log, ticket, run);

      if (!report) return;

      const recorded: Types.Recorded = await this.savePost(context, ticket, run, report);

      if (recorded.applied) await this.afterCommit(context, recorded.applied);
    } catch (err) {
      logger.error(
        { ...log, err: toLoggable(err) },
        'Failed to post to Slack or to save how it went, the next sweep tries again',
      );
    }
  }

  // NOTE: tried again, as a message whose post is not saved is posted twice
  private async savePost(
    context: RequestContext,
    ticket: Types.Ticket,
    run: Types.RequestedRun,
    report: Types.RunReport,
    tries: number = Constants.Slack.SAVE_TRIES,
  ): Promise<Types.Recorded> {
    try {
      const recorded: Types.Recorded = await this.ticketsModel.transaction(async (model) => {
        const locked: Types.PipelineTicket = await this.lockTicket(model, ticket.id);
        const current: Types.Run = this.findRun(locked, run.id) ?? run;
        const result: Types.Recorded = await this.record(
          model,
          context,
          locked,
          current,
          report,
          [],
        );

        return result;
      });

      return recorded;
    } catch (err) {
      if (tries <= 1) throw err;

      await sleep(Constants.Slack.SAVE_DELAY_MS);

      const recorded: Types.Recorded = await this.savePost(context, ticket, run, report, tries - 1);

      return recorded;
    }
  }

  // NOTE: the message's channel and ts are kept, so a later step can update it or reply in its thread; undefined when Slack was down for the first post
  private async sendToSlack(
    log: object,
    ticket: Types.Ticket,
    { attempt }: Types.RequestedRun,
  ): Promise<Types.RunReport | undefined> {
    const cost_usd: number = Constants.Slack.COST_USD;
    // NOTE: outside the try, as a failed read is no failed post: the run stays open and the sweep posts again
    const text: string = await this.toDoneMessage(ticket);

    try {
      if (!this.slack) throw new Error('SLACK_CHANNEL is not set');

      const message: SlackMessage = await this.slack.post(text);
      const posted: Types.RunReport = {
        status: 'succeeded',
        output: { result: { ...message } },
        cost_usd,
      };

      return posted;
    } catch (err) {
      const reason: string = toSlackError(err);

      logger.warn({ ...log, error: reason }, 'Failed to post to Slack');

      if (attempt === 1 && isSlackDown(err)) return undefined;

      const failed: Types.RunReport = { status: 'failed', reason, cost_usd };

      return failed;
    }
  }

  private async toDoneMessage(ticket: Types.Ticket): Promise<string> {
    const parts: Types.PartRow[] = await this.ticketsModel.listParts([ticket.id]);

    if (isEmpty(parts)) {
      const merged: string = toMergedMessage(ticket, env.PUBLIC_URL);

      return merged;
    }

    const progress: Types.PartsProgress = this.toPartsProgress(parts, ticket.cost_usd);
    const ended: string = toEpicDoneMessage(ticket, progress, env.PUBLIC_URL);

    return ended;
  }

  private isMerge(action: Types.PipelineAction): boolean {
    const merge: boolean = action.type === 'merge';

    return merge;
  }

  private isCreateParts(action: Types.PipelineAction): boolean {
    const createParts: boolean = action.type === 'create_parts';

    return createParts;
  }

  private isClose(action: Types.PipelineAction): boolean {
    const close: boolean = action.type === 'close_pull_requests';

    return close;
  }

  private async publish(
    context: RequestContext,
    { ticket, requested }: Types.Applied,
  ): Promise<void> {
    for (const run of requested) {
      const station: Types.RunStation = run.station;

      if (!this.isAgentStation(station)) continue;

      try {
        const message: Types.StationRequested = this.toStationRequested(run, station, ticket);

        await this.publishStationRequested(context, message);
      } catch {
        // NOTE: logged by publishStationRequested; the sweep fails the requested run and it retries
      }
    }
  }

  // NOTE: the message that starts an agent, the same from Kafka and from GET /v1/controller/runs
  private toStationRequested(
    run: Types.Run,
    station: Types.AgentStation,
    ticket: Types.StartedTicket,
  ): Types.StationRequested {
    const message: Types.StationRequested = {
      run_id: run.id,
      ticket_id: ticket.id,
      ticket_key: ticket.key,
      station,
      agent_type: Types.STATION_AGENT_TYPES[station],
      attempt: run.attempt,
      repositories: ticket.repositories,
      organization: ticket.organization,
      // NOTE: both codes are made here and never stored
      ...(this.isPaidByPlan(run) && {
        run_code: this.aiCredentialsService.createRunCode(run.id),
      }),
      ...(this.mcpServersService.isOn() && {
        mcp_code: this.mcpServersService.createCode(run.id),
      }),
    };

    return message;
  }

  // NOTE: none when it cannot be made, so one run never holds up the others; the sweep fails that run
  private toWaitingMessages({ run, ticket }: Types.WaitingRun): Types.StationRequested[] {
    const { id: run_id, station }: Types.Run = run;

    if (!this.isAgentStation(station)) return [];

    try {
      const message: Types.StationRequested = this.toStationRequested(run, station, ticket);

      return [message];
    } catch (err) {
      logger.error(
        { err: toLoggable(err), run_id, ticket_id: ticket.id, ticket_key: ticket.key },
        'Failed to list a waiting run for the controller',
      );

      return [];
    }
  }

  // NOTE: one forge does not know counts as ended too: its ticket is gone
  private async listEnded(ids: string[]): Promise<string[]> {
    if (isEmpty(ids)) return [];

    const open: string[] = await this.ticketsModel.listOpenRunIds(ids);
    const ended: string[] = ids.filter((id) => !open.includes(id));

    return ended;
  }

  // NOTE: a merge that throws leaves the ticket merge-pending, so the sweep merges it again
  private async merge(context: RequestContext, ticket: Types.LoggedTicket): Promise<void> {
    const log: Types.LogFields = this.logFields(context, ticket);

    try {
      await this.pullRequestsMerge(log, ticket.id);

      const applied: Types.Applied | undefined = await this.ticketsModel.transaction((model) =>
        this.applyMerge(model, context, ticket.id),
      );

      if (applied) await this.afterCommit(context, applied);
    } catch (err) {
      logger.error(
        { ...log, err: toLoggable(err) },
        'Failed to merge the pull requests; the sweep merges them again',
      );
    }
  }

  // NOTE: merged is read from the rows under the lock: the hook may have finished it first
  private async applyMerge(
    model: TicketsModel,
    context: RequestContext,
    ticketId: string,
  ): Promise<Types.Applied | undefined> {
    const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, false);

    if (!ticket || !this.isMergePending(ticket)) {
      logger.info({ context, ticket_id: ticketId }, 'Dropped the merge of a ticket that moved on');

      return undefined;
    }

    const input: Types.PipelineInput = await this.mergeResultOf(model, ticketId);
    const applied: Types.Applied = await this.apply(model, context, ticket, input);

    return applied;
  }

  // NOTE: no pull requests is merge_failed: a person decides, nothing was merged
  private async mergeResultOf(model: TicketsModel, ticketId: string): Promise<Types.PipelineInput> {
    const pulls: PullRequestRow[] = await model.listPullRequests(ticketId);
    const merged: boolean = !isEmpty(pulls) && pulls.every((pull) => this.isMerged(pull));
    const input: Types.PipelineInput = merged ? { type: 'merged' } : { type: 'merge_failed' };

    return input;
  }

  // NOTE: in progress at review with no open run (also TicketsModel.listMergePending; change both)
  private isMergePending(ticket: Types.MergingTicket): boolean {
    const pending: boolean =
      this.isInProgress(ticket.status) && this.isReview(ticket.station) && !this.hasOpenRun(ticket);

    return pending;
  }

  // NOTE: in progress at build with no open run (also TicketsModel.listChecksPending; change both)
  private isChecksPending(ticket: Types.PipelineTicket): boolean {
    const pending: boolean =
      this.isInProgress(ticket.status) && this.isBuild(ticket.station) && !this.hasOpenRun(ticket);

    return pending;
  }

  private hasOpenRun({ runs }: Pick<Types.MergingTicket, 'runs'>): boolean {
    const open: boolean = runs.some(({ status }) => !this.isEnded(status));

    return open;
  }

  private findOpenRun(ticket: Types.PipelineTicket): Types.Run | undefined {
    const open: Types.Run | undefined = ticket.runs.find(({ status }) => !this.isEnded(status));

    return open;
  }

  // NOTE: best effort: the ticket stays cancelled whatever GitHub answers
  private async closePullRequests(
    context: RequestContext,
    ticket: Types.LoggedTicket,
  ): Promise<void> {
    const log: Types.LogFields = this.logFields(context, ticket);

    try {
      await this.pullRequestsClose(log, ticket.id);
    } catch (err) {
      logger.error({ ...log, err: toLoggable(err) }, 'Failed to close the pull requests');
    }
  }

  // NOTE: the backstop for a merge cut short between the commit and GitHub, e.g. by a crash
  private async sweepMerges(cutoff: number): Promise<void> {
    if (this.closing) return;

    const pending: string[] = await this.ticketsModel.listMergePending(cutoff);

    await this.sweepEach(
      pending,
      'Failed to merge again a ticket left waiting for its merge',
      (context, ticketId) => this.mergeAgain(context, ticketId, cutoff),
    );
  }

  // NOTE: the backstop for a start cut short after a task ended, e.g. by a crash
  private async sweepParts(): Promise<void> {
    if (this.closing) return;

    const parentIds: string[] = await this.ticketsModel.listOpenParents();

    await this.sweepEach(parentIds, 'Failed to start the tasks of an epic', (context, parentId) =>
      this.moveParts(context, parentId),
    );
  }

  // NOTE: one that fails is logged and the next goes on. Sequential, so a slow GitHub sees one call of forge's at a time
  private async sweepEach(
    ticketIds: string[],
    failure: string,
    work: (context: RequestContext, ticketId: string, index: number) => Promise<void>,
  ): Promise<void> {
    for (const [index, ticketId] of ticketIds.entries()) {
      if (this.closing) return;

      const context: RequestContext = {
        [Constants.Headers.X_REQUEST_ID]: randomUUID(),
        ticket_id: ticketId,
      };

      try {
        await work(context, ticketId, index);
      } catch (err) {
        logger.error({ err: toLoggable(err), context }, failure);
      }
    }
  }

  // NOTE: SKIP LOCKED, then bump modified, so one replica merges it; merged ones are skipped
  private async mergeAgain(
    context: RequestContext,
    ticketId: string,
    cutoff: number,
  ): Promise<void> {
    const claimed: Types.PipelineTicket | undefined = await this.ticketsModel.transaction(
      async (model) => {
        const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(
          ticketId,
          true,
        );

        if (!ticket || !this.isMergePending(ticket) || !this.isModifiedBefore(ticket, cutoff))
          return undefined;

        await model.touch(ticketId);

        return ticket;
      },
    );

    if (!claimed) return;

    const log: Types.LogFields = this.logFields(context, claimed);

    logger.warn(log, 'Merging again a ticket left waiting for its merge');

    await this.merge(context, claimed);
  }

  // NOTE: how forge learns of a merge by hand without the hook; one the hook reported already is not listed
  async sweepMerged(): Promise<void> {
    const mergeable: string[] = await this.ticketsModel.listMergeable();

    await this.sweepEach(
      mergeable,
      "Failed to record a ticket's merged pull requests",
      (context, ticketId) => this.sweepTicketMerged(context, ticketId),
    );
  }

  // NOTE: GitHub is read outside the ticket's lock; recordPullRequest then reads the ticket again under it
  private async sweepTicketMerged(context: RequestContext, ticketId: string): Promise<void> {
    const pulls: PullRequestRow[] = await this.listUnmerged(ticketId);

    for (const pull of pulls) {
      const merged: Types.MergedPullRequest | undefined = await this.findHandMerge(
        { context },
        pull,
      );

      if (!merged) continue;

      const applied: Types.Applied | undefined = await this.ticketsModel.transaction((model) =>
        this.recordPullRequest(model, context, merged),
      );

      if (applied) await this.afterCommit(context, applied);
    }
  }

  // NOTE: how forge learns of a review on GitHub: an approval there decides the gate as one in forge does
  async sweepReviews(): Promise<void> {
    const open: Types.Gate[] = await this.ticketsModel.listOpenCodeReviews();
    const ticketIds: string[] = open.map(({ ticket_id }) => ticket_id);

    await this.sweepEach(
      ticketIds,
      'Failed to decide a gate from its reviews',
      (context, _ticketId, index) => this.sweepGateReviews(context, open[index]),
    );
  }

  // NOTE: GitHub is read outside the ticket's lock; the lock then checks that the ticket still waits at this gate.
  // SKIP LOCKED, so a person never waits on the sweep
  private async sweepGateReviews(context: RequestContext, gate: Types.Gate): Promise<void> {
    const reviewed: Types.ReviewedPullRequest[] = await this.readReviews(context, gate.ticket_id);
    const answering: Types.Gate[] = await this.listAnswering(gate.ticket_id);
    const decision: Types.ReviewDecision | undefined = this.toReviewDecision(
      gate,
      reviewed,
      answering,
    );

    const isFixing: boolean = await this.sweepConflicts(context, gate, reviewed, decision);

    if (!decision || isFixing) return;

    const isReady: boolean = await this.isReadyToDecide(context, gate, decision);

    if (!isReady) return;

    const decided: Types.DecidedGate | undefined = await this.ticketsModel.transaction((model) =>
      this.decideByReviews(model, context, gate, decision, reviewed),
    );

    if (decided) await this.afterCommit(context, decided.applied);
  }

  // NOTE: an approval waits for the checks: a merge now would be refused, and the gate it opens would need a second one
  private async isReadyToDecide(
    context: RequestContext,
    { ticket_id }: Types.Gate,
    { input }: Types.ReviewDecision,
  ): Promise<boolean> {
    if (!this.isApprovedStatus(input.status)) return true;

    const ready: boolean = await this.isChecksFinished(context, ticket_id);

    return ready;
  }

  private async decideByReviews(
    model: TicketsModel,
    context: RequestContext,
    gate: Types.Gate,
    { input, decidedBy }: Types.ReviewDecision,
    reviewed: Types.ReviewedPullRequest[],
  ): Promise<Types.DecidedGate | undefined> {
    const { id, ticket_id }: Types.Gate = gate;
    const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(ticket_id, true);

    if (!ticket || !this.isOpenGate(ticket, id)) return undefined;

    // NOTE: both saved, not passed on: a merge the sweep repeats after a crash is held to the commits too, and the
    // fix run a person asked for also gets the conflicts
    if (this.isApprovedStatus(input.status)) await this.pinApproved(model, reviewed);
    else await this.saveConflicts(model, ticket_id, reviewed);

    const chosen: PullRequestRow[] | undefined = await this.resolveChoice(model, gate, input);
    const resolved: Types.DecideGateInput = this.withChoice(input, chosen);
    const decided: Types.DecidedGate = await this.applyDecision(model, context, ticket, id, {
      input: resolved,
      decidedBy,
    });

    return decided;
  }

  // NOTE: answers whether a fix run took the gate. Before an approval, as a commit that conflicts cannot merge; not when
  // a person asked for changes, whose fix run gets the conflicts too
  private async sweepConflicts(
    context: RequestContext,
    gate: Types.Gate,
    reviewed: Types.ReviewedPullRequest[],
    decision?: Types.ReviewDecision,
  ): Promise<boolean> {
    const isAsked: boolean = Boolean(decision && this.isChangesRequested(decision.input.status));
    const hasNews: boolean =
      this.isAllOpen(reviewed) && reviewed.some((read) => this.hasConflictNews(read));

    if (isAsked || !hasNews) return false;

    const decided: Types.DecidedGate | undefined = await this.ticketsModel.transaction((model) =>
      this.decideByConflicts(model, context, gate, reviewed),
    );

    if (!decided) return false;

    await this.afterCommit(context, decided.applied);

    return true;
  }

  // NOTE: under the ticket's lock; undefined leaves the gate open, with why saved on the pull requests that conflict
  private async decideByConflicts(
    model: TicketsModel,
    context: RequestContext,
    { id, ticket_id }: Types.Gate,
    reviewed: Types.ReviewedPullRequest[],
  ): Promise<Types.DecidedGate | undefined> {
    const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(ticket_id, true);

    if (!ticket || !this.isOpenGate(ticket, id)) return undefined;

    const conflicts: Types.ReviewedPullRequest[] = await this.saveConflicts(
      model,
      ticket_id,
      reviewed,
    );

    if (isEmpty(conflicts)) return undefined;

    const gates: Types.Gate[] = await model.listGates(ticket_id, 'code_review');
    const decided: Types.Gate[] = gates.filter((gate) => !this.isUndecided(gate));
    const rounds: number = this.countConflictRounds(decided);
    const canFix: boolean = await this.canFixConflicts(model, ticket, decided, rounds);

    if (!canFix) {
      await this.saveUnfixed(model, conflicts, rounds);

      return undefined;
    }

    const comment: string = this.toConflictComment(conflicts);
    const fix: Types.DecidedGate = await this.applyDecision(model, context, ticket, id, {
      input: { status: 'changes_requested', comment },
      decidedBy: Constants.Tickets.DECIDED_BY_FORGE,
    });

    return fix;
  }

  // NOTE: answers those that conflict. The rows are read again under the lock, to leave out what merged since; one GitHub
  // does not know yet keeps what was saved
  private async saveConflicts(
    model: TicketsModel,
    ticketId: string,
    reviewed: Types.ReviewedPullRequest[],
  ): Promise<Types.ReviewedPullRequest[]> {
    const pulls: PullRequestRow[] = await model.listPullRequests(ticketId);
    const unmerged: PullRequestRow[] = this.toUnmerged(pulls);
    const current: Types.ReviewedPullRequest[] = reviewed.flatMap((read) =>
      unmerged.filter(({ id }) => id === read.pull.id).map((pull) => ({ ...read, pull })),
    );

    for (const read of current) await this.saveConflict(model, read);

    const conflicts: Types.ReviewedPullRequest[] = current.filter((read) =>
      this.isConflicting(read),
    );

    return conflicts;
  }

  private async saveConflict(model: TicketsModel, read: Types.ReviewedPullRequest): Promise<void> {
    const { pull, base }: Types.ReviewedPullRequest = read;
    const clearError: boolean = this.isConflictError(pull);

    if (this.isConflicting(read) && pull.conflicts_with !== base)
      await model.setConflict(pull.id, base);

    if (this.isConflictGone(read)) await model.clearConflict(pull.id, clearError);
  }

  // NOTE: only when it differs, so a sweep that finds nothing new writes nothing
  private async saveUnfixed(
    model: TicketsModel,
    conflicts: Types.ReviewedPullRequest[],
    rounds: number,
  ): Promise<void> {
    for (const { pull, base } of conflicts) {
      const reason: string = this.toUnfixedReason(base, rounds);

      if (pull.merge_error !== reason) await model.setConflict(pull.id, base, reason);
    }
  }

  // NOTE: with the runs turned off nothing was tried, so it only says that it conflicts
  private toUnfixedReason(base: string, rounds: number): string {
    const { CONFLICT, CONFLICT_ROUNDS, CONFLICT_ROUNDS_END }: typeof Constants.MergeRefusals =
      Constants.MergeRefusals;

    const max: number = env.CONFLICTS_MAX_ROUNDS;
    const spent: string = this.isSpent(rounds, max)
      ? `${CONFLICT_ROUNDS}${max}${CONFLICT_ROUNDS_END}`
      : Constants.Common.EMPTY_STRING;

    const reason: string = `${CONFLICT}${base}${spent}`;

    return reason;
  }

  private isSpent(rounds: number, max: number): boolean {
    const spent: boolean = max > 0 && rounds >= max;

    return spent;
  }

  // NOTE: a ticket stamped before the wording existed has none: a fix run would not know what to do
  private async canFixConflicts(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    decided: Types.Gate[],
    rounds: number,
  ): Promise<boolean> {
    const hasWording: boolean = Boolean(ticket.copy.tasks?.build?.conflicts);
    const hasRounds: boolean = rounds < env.CONFLICTS_MAX_ROUNDS;
    const isPossible: boolean = hasWording && hasRounds && this.isPastReview(ticket.runs, decided);

    if (!isPossible) return false;

    const isRefused: boolean = await this.isRefusedByReview(model, ticket, decided);
    const canFix: boolean = !isRefused;

    return canFix;
  }

  // NOTE: forge starts no build at a gate its reviewer refused, until a person approves the code
  private async isRefusedByReview(
    model: TicketsModel,
    { id, runs }: Types.PipelineTicket,
    decided: Types.Gate[],
  ): Promise<boolean> {
    const run: Types.Run | undefined = runs.at(-1);

    if (!run || !isSucceededReview(run) || this.isLastApproved(decided)) return false;

    const { output }: Types.RunOutcome = await model.getRunOutcome(run.id);
    const reviews: Types.PullRequestReview[] = this.readOutputReviews(output);

    if (isEmpty(reviews)) return false;

    const pulls: PullRequestRow[] = await model.listPullRequests(id);
    const verdicts: Types.JudgedVerdict[] = this.toVerdicts(reviews, pulls);
    const refused: boolean = verdicts.some((verdict) => !this.isApprove(verdict));

    return refused;
  }

  private isLastApproved(decided: Types.Gate[]): boolean {
    const gate: Types.Gate | undefined = decided.at(-1);
    const approved: boolean = gate !== undefined && this.isApprovedStatus(gate.status);

    return approved;
  }

  // NOTE: not at a gate that opened because the checks failed or never finished: the code was not reviewed yet
  private isPastReview(runs: Types.Run[], decided: Types.Gate[]): boolean {
    const run: Types.Run | undefined = runs.at(-1);
    const wasReviewed: boolean = run !== undefined && this.isReview(run.station);
    const past: boolean = wasReviewed || this.isLastApproved(decided);

    return past;
  }

  private isUndecided({ status }: Types.Gate): boolean {
    const undecided: boolean = status === 'open';

    return undecided;
  }

  // NOTE: the gates forge closed since anyone else last decided one
  private countConflictRounds(decided: Types.Gate[]): number {
    const last: number = decided.findLastIndex((gate) => !isDecidedByForge(gate));
    const rounds: number = decided.length - 1 - last;

    return rounds;
  }

  // NOTE: what a person reads in the ticket's history, one line per pull request
  private toConflictComment(conflicts: Types.ReviewedPullRequest[]): string {
    const { CONFLICT_PREFIX, CONFLICTS_WITH, NEWLINE }: typeof Constants.Tickets =
      Constants.Tickets;

    const comment: string = conflicts
      .map(({ pull, base }) => `${CONFLICT_PREFIX}${this.toPullKey(pull)}${CONFLICTS_WITH}${base}`)
      .join(NEWLINE);

    return comment;
  }

  private hasConflictNews(read: Types.ReviewedPullRequest): boolean {
    const news: boolean = this.isConflicting(read) || this.isConflictGone(read);

    return news;
  }

  private isConflictGone({ mergeable, pull }: Types.ReviewedPullRequest): boolean {
    const wasConflicting: boolean = Boolean(pull.conflicts_with) || this.isConflictError(pull);
    const gone: boolean = this.isMergeable(mergeable) && wasConflicting;

    return gone;
  }

  private isMergeable(mergeable: Mergeable): boolean {
    const isMergeable: boolean = mergeable === 'MERGEABLE';

    return isMergeable;
  }

  private isConflictError({ merge_error }: PullRequestRow): boolean {
    const isConflict: boolean = Boolean(merge_error?.startsWith(Constants.MergeRefusals.CONFLICT));

    return isConflict;
  }

  private isApprovedStatus(status: Types.GateStatus): boolean {
    const approved: boolean = status === 'approved';

    return approved;
  }

  // NOTE: false too when one cannot be read, or was a draft until now
  private async isChecksFinished(context: RequestContext, ticketId: string): Promise<boolean> {
    const checked: Types.CheckedPullRequest[] | undefined = await this.readChecks(
      context,
      ticketId,
    );

    const finished: boolean = Boolean(checked) && !this.isAnyPending(checked);

    return finished;
  }

  private isAnyPending(checked: Types.CheckedPullRequest[] = []): boolean {
    const pending: boolean = checked.some(({ checks }) => this.isPendingChecks(checks));

    return pending;
  }

  private isPendingChecks({ status }: PullRequestChecks): boolean {
    const pending: boolean = status === 'pending';

    return pending;
  }

  private async pinApproved(
    model: TicketsModel,
    reviewed: Types.ReviewedPullRequest[],
  ): Promise<void> {
    for (const { pull, sha } of reviewed) await model.setApproved(pull.id, sha);
  }

  // NOTE: none when one cannot be read: a gate is never decided on half of the pull requests
  private async readReviews(
    context: RequestContext,
    ticketId: string,
  ): Promise<Types.ReviewedPullRequest[]> {
    const pulls: PullRequestRow[] = await this.listUnmerged(ticketId);
    const reviewed: Types.ReviewedPullRequest[] = [];

    try {
      for (const pull of pulls) {
        const read: PullRequestReviews = await this.github
          .of(pull.repository)
          .getReviews(pull.repository, pull.number);

        reviewed.push({ pull, ...read });
      }
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ context, ticket_id: ticketId, error }, 'Failed to read the reviews');

      return [];
    }

    return reviewed;
  }

  // NOTE: one request for changes decides, also one sent before the gate opened that no fix run got. An approval is
  // needed on every pull request, sent after the gate opened: after a failed merge a new gate opens, and the approval
  // before it would merge again every sweep. With one closed a person decides: a fix run would work on it for nothing
  private toReviewDecision(
    gate: Types.Gate,
    reviewed: Types.ReviewedPullRequest[],
    answering: Types.Gate[],
  ): Types.ReviewDecision | undefined {
    if (isEmpty(reviewed) || !this.isAllOpen(reviewed)) return undefined;

    const unmet: Types.ReviewedPullRequest[] = reviewed.map((read) => {
      const answered: number = this.toAnswered(answering, read.pull);
      const open: Types.ReviewedPullRequest = this.toUnmet(read, answered);

      return open;
    });

    const changes: PullRequestReview[] = unmet.flatMap(({ reviews }) => reviews);

    if (!isEmpty(changes)) {
      const comment: string = this.toReviewComment(unmet);
      const decidedBy: string = this.toReviewer(changes);

      return { input: { status: 'changes_requested', comment }, decidedBy };
    }

    const approval: Types.ReviewDecision | undefined = this.toApproval(gate, reviewed);

    return approval;
  }

  private toUnmet(read: Types.ReviewedPullRequest, answered: number): Types.ReviewedPullRequest {
    const reviews: PullRequestReview[] = read.reviews.filter((review) =>
      this.isUnmet(review, answered),
    );

    const unmet: Types.ReviewedPullRequest = { ...read, reviews };

    return unmet;
  }

  private isAllOpen(reviewed: Types.ReviewedPullRequest[]): boolean {
    const isAllOpen: boolean = reviewed.every(({ state }) => this.isOpenState(state));

    return isAllOpen;
  }

  private toApproval(
    gate: Types.Gate,
    reviewed: Types.ReviewedPullRequest[],
  ): Types.ReviewDecision | undefined {
    const fresh: Types.ReviewedPullRequest[] = reviewed.map((read) => this.toFresh(read, gate));

    // NOTE: with the older reviews too, as an older request for changes to the same commit still stands
    const isApproved: boolean = [...reviewed, ...fresh].every((read) =>
      this.isApprovedOnGitHub(read),
    );

    if (!isApproved) return undefined;

    const approvals: PullRequestReview[] = fresh.flatMap(({ reviews }) =>
      reviews.filter(({ current }) => current),
    );

    const decidedBy: string = this.toReviewer(approvals);

    return { input: { status: 'approved' }, decidedBy };
  }

  // NOTE: up to two seconds early, as GitHub's times have whole seconds: at worst a merge that failed right after its
  // approval is tried once more, where a review sent as the gate opened would never count
  private toFresh(
    read: Types.ReviewedPullRequest,
    { created }: Types.Gate,
  ): Types.ReviewedPullRequest {
    const opened: number = Date.parse(created) - Constants.GitHub.TIME_STEP;
    const reviews: PullRequestReview[] = read.reviews.filter(({ submitted }) => submitted > opened);
    const fresh: Types.ReviewedPullRequest = { ...read, reviews };

    return fresh;
  }

  private asksForChanges({ state }: PullRequestReview): boolean {
    const asks: boolean = state === Constants.GitHub.CHANGES_REQUESTED;

    return asks;
  }

  // NOTE: of the last commit, with no request for changes to that same commit
  private isApprovedOnGitHub({ state, reviews }: PullRequestReviews): boolean {
    const current: PullRequestReview[] = reviews.filter((review) => review.current);
    const isRefused: boolean = current.some((review) => this.asksForChanges(review));
    const approved: boolean = this.isOpenState(state) && !isEmpty(current) && !isRefused;

    return approved;
  }

  private isOpenState(state: PullState): boolean {
    const open: boolean = state === Constants.GitHub.PULL_OPEN;

    return open;
  }

  // NOTE: what the fix run is told, each review under its pull request; it says so when it is cut
  private toReviewComment(unmet: Types.ReviewedPullRequest[]): string {
    const { MAX_REVIEW_COMMENT: max, REVIEW_CUT: cut, NEWLINE } = Constants.GitHub;
    const comments: string[] = unmet.flatMap(({ pull, reviews }) =>
      reviews.map((review) => this.toReviewItem(pull, review)),
    );

    const all: string = stripNul(comments.join(NEWLINE));
    const comment: string = all.length > max ? `${all.slice(0, max - cut.length)}${cut}` : all;

    return comment;
  }

  private toReviewItem(pull: PullRequestRow, { comment }: PullRequestReview): string {
    const text: string = comment || Constants.GitHub.NO_REVIEW_COMMENT;
    const item: string = `${this.toPullKey(pull)}: ${text}`;

    return item;
  }

  private toPullKey({ repository, number }: Types.PullRequestKey): string {
    const key: string = `${repository}${Constants.GitHub.PULL_KEY_SEPARATOR}${number}`;

    return key;
  }

  // NOTE: the last one, whose review made the decision
  private toReviewer(reviews: PullRequestReview[]): string {
    const [last]: PullRequestReview[] = reviews.toSorted((a, b) => b.submitted - a.submitted);
    const decidedBy: string = this.toDecidedBy(last.login);

    return decidedBy;
  }

  // NOTE: how forge learns that checks finished: GitHub is asked every sweep, as no hook says that all of them did
  async sweepChecks(): Promise<void> {
    const cutoff: number = Date.now() - env.CHECKS_GRACE;
    const pending: string[] = await this.ticketsModel.listChecksPending(cutoff);

    await this.sweepEach(pending, "Failed to move on a ticket's checks", (context, ticketId) =>
      this.sweepTicketChecks(context, ticketId),
    );
  }

  // NOTE: GitHub is read outside the ticket's lock; the lock then checks that the ticket still waits for the same build
  private async sweepTicketChecks(context: RequestContext, ticketId: string): Promise<void> {
    const ticket: Types.Ticket | undefined = await this.ticketsModel.getById(ticketId);
    const build: Types.RunSummary | undefined = ticket && this.findLastBuild(ticket.runs);

    if (!build) return;

    const checked: Types.CheckedPullRequest[] | undefined = await this.readChecks(
      context,
      ticketId,
    );

    const awaited: Types.AwaitedChecks = {
      ticketId,
      runId: build.id,
      ...(checked && { checked }),
    };

    const applied: Types.Applied | undefined = await this.ticketsModel.transaction((model) =>
      this.applyChecks(model, context, awaited),
    );

    if (applied) await this.afterCommit(context, applied);
  }

  private findLastBuild<T extends Pick<Types.Run, 'station'>>(runs: T[]): T | undefined {
    const last: T | undefined = runs.findLast(({ station }) => this.isBuild(station));

    return last;
  }

  // NOTE: undefined when GitHub cannot be read, which is never taken for a pull request without checks, and when one
  // was a draft or merged by hand only now
  private async readChecks(
    context: RequestContext,
    ticketId: string,
  ): Promise<Types.CheckedPullRequest[] | undefined> {
    const pulls: PullRequestRow[] = await this.listUnmerged(ticketId);
    const checked: Types.CheckedPullRequest[] = [];
    let isReady: boolean = true;

    try {
      for (const pull of pulls) {
        const checks: PullRequestChecks = await this.github
          .of(pull.repository)
          .getChecks(pull.repository, pull.number);
        const wasDraft: boolean = await this.markReady(pull, checks);

        // NOTE: merged by hand since sweepMerged looked: the next one records it
        const wasMerged: boolean = await this.isMergedMeanwhile({ context }, pull, checks);

        if (wasDraft || wasMerged) isReady = false;

        checked.push({ pull, checks });
      }
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ context, ticket_id: ticketId, error }, 'Failed to read the checks');

      return undefined;
    }

    // NOTE: what a draft skipped starts only now, so the next sweep reads the checks
    const read: Types.CheckedPullRequest[] | undefined = isReady ? checked : undefined;

    return read;
  }

  private async isMergedMeanwhile(
    log: object,
    pull: PullRequestRow,
    checks: PullRequestChecks,
  ): Promise<boolean> {
    if (!this.isMergedState(checks)) return false;

    const found: Types.MergedPullRequest | undefined = await this.findHandMerge(log, pull);
    const merged: boolean = Boolean(found);

    return merged;
  }

  // NOTE: true for a draft of forge's own that is ready for review from now on: a repo may skip checks on a draft
  private async markReady(
    { repository, number }: PullRequestRow,
    { draft }: PullRequestChecks,
  ): Promise<boolean> {
    if (!draft) return false;

    const github: GitHubClient = this.github.of(repository);
    const remote: GitHubPullRequest = await github.getPullRequest(repository, number);
    const refusal: string | undefined = await this.findPullRefusal(remote);

    if (refusal) return false;

    if (remote.draft) await github.markReadyForReview(remote.node_id);

    return true;
  }

  // NOTE: SKIP LOCKED, so a report or a person never waits on the sweep; the next one takes the ticket
  private async applyChecks(
    model: TicketsModel,
    context: RequestContext,
    { ticketId, runId, checked }: Types.AwaitedChecks,
  ): Promise<Types.Applied | undefined> {
    const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, true);
    const build: Types.Run | undefined = ticket && this.findLastBuild(ticket.runs);

    if (!ticket || !this.isChecksPending(ticket) || build?.id !== runId) return undefined;

    const result: Types.ChecksResult | undefined = this.toChecksResult(build, checked);

    if (!result) return undefined;

    for (const { pull, checks } of checked ?? []) {
      await model.setChecks(pull.id, checks);

      // NOTE: not of this build, or it would have been waited for: recorded, so nothing tries to merge it
      if (this.isMergedState(checks)) await model.setMerged(pull.id);
    }

    const input: Types.PipelineInput = { type: 'checks_ended', result };
    const applied: Types.Applied = await this.apply(model, context, ticket, input);

    return applied;
  }

  // NOTE: undefined while forge waits: until every pull request's checks finish, so one fix run gets all that failed.
  // The time is from the build's end, as an edit of the ticket moves its modified
  private toChecksResult(
    { finished, modified }: Types.Run,
    checked?: Types.CheckedPullRequest[],
  ): Types.ChecksResult | undefined {
    const allOpen: boolean = (checked ?? []).every(
      ({ checks }) => checks.state === Constants.GitHub.PULL_OPEN,
    );

    if (!allOpen) return 'closed';

    if (!checked || this.isAnyPending(checked)) {
      const deadline: number = (finished ?? modified) + env.CHECKS_TIMEOUT;
      const timedOut: Types.ChecksResult | undefined =
        Date.now() > deadline ? 'timed_out' : undefined;

      return timedOut;
    }

    const statuses: ChecksStatus[] = checked.map(({ checks }) => checks.status);
    const result: Types.ChecksResult = statuses.includes('failed') ? 'failed' : 'passed';

    return result;
  }

  private isMergedState({ state }: PullRequestChecks): boolean {
    const merged: boolean = state === Constants.GitHub.PULL_MERGED;

    return merged;
  }

  private isModifiedBefore(ticket: Types.PipelineTicket, cutoff: number): boolean {
    const before: boolean = Date.parse(ticket.modified) < cutoff;

    return before;
  }

  // NOTE: one transaction under the ticket's lock: the gate closes with the move, or a 409
  async decideGate(ctx: Context, input: Types.DecideGateInput): Promise<Types.Gate> {
    const context: RequestContext = ctx.context;
    const open: Types.Gate = ctx.state.gate;
    const userId: string = ctx.get(Constants.Headers.X_USER_ID);

    this.checkDecision(open, input);

    const decided: Types.DecidedGate = await this.ticketsModel.transaction(async (model) => {
      const ticket: Types.PipelineTicket = await this.lockGateTicket(model, open);

      await this.checkSplit(model, open, input);

      const chosen: PullRequestRow[] | undefined = await this.resolveChoice(model, open, input);
      const chosenIds: string[] | undefined = chosen?.map(({ id }) => id);
      const resolved: Types.DecideGateInput = this.withChoice(input, chosen);

      await model.clearApproved(ticket.id, chosenIds);

      const applied: Types.DecidedGate = await this.applyDecision(model, context, ticket, open.id, {
        input: resolved,
        decidedBy: userId,
      });

      return applied;
    });

    await this.afterCommit(context, decided.applied);

    return decided.gate;
  }

  // NOTE: the caller holds the ticket's lock and checked that it waits at this gate
  private async applyDecision(
    model: TicketsModel,
    context: RequestContext,
    ticket: Types.PipelineTicket,
    gateId: string,
    { input, decidedBy }: Types.ReviewDecision,
  ): Promise<Types.DecidedGate> {
    const gate: Types.Gate = await this.closeGate(model, gateId, input, decidedBy);

    if (this.sendsComments(gate.kind, input.status)) {
      await model.sendPlanComments(ticket.id, gateId);
    }

    const decision: Types.GateDecidedInput = {
      type: 'gate_decided',
      kind: gate.kind,
      decision: input.status,
      ...(this.isSplitSent(input) && { split: input.split }),
    };

    const applied: Types.Applied = await this.apply(model, context, ticket, decision);

    return { gate, applied };
  }

  // NOTE: what an approval of a code_review is for: the pull requests it names, else all left to merge; undefined for
  // any other decision
  private async resolveChoice(
    model: TicketsModel,
    gate: Types.Gate,
    { status, pull_requests }: Types.DecideGateInput,
  ): Promise<PullRequestRow[] | undefined> {
    if (!this.isCodeReview(gate) || !this.isApprovedStatus(status)) return undefined;

    const pulls: PullRequestRow[] = await model.listPullRequests(gate.ticket_id);

    for (const key of pull_requests ?? []) this.assertChoosable(key, pulls);

    const unmerged: PullRequestRow[] = this.toUnmerged(pulls);
    const chosen: PullRequestRow[] = this.toChosen(unmerged, pull_requests);

    return chosen;
  }

  private assertChoosable(key: Types.PullRequestKey, pulls: PullRequestRow[]): void {
    const pull: PullRequestRow | undefined = pulls.find((row) => isSamePullRequest(key, row));

    if (!pull)
      throw new BadRequestError(`${this.toPullKey(key)} is not a pull request of this ticket`);

    if (this.isMerged(pull)) throw new BadRequestError(`${this.toPullKey(key)} is already merged`);
  }

  private withChoice(
    input: Types.DecideGateInput,
    chosen: PullRequestRow[] = [],
  ): Types.DecideGateInput {
    const pull_requests: Types.PullRequestKey[] = chosen.map(({ repository, number }) => ({
      repository,
      number,
    }));

    const resolved: Types.DecideGateInput = {
      ...input,
      ...(!isEmpty(pull_requests) && { pull_requests }),
    };

    return resolved;
  }

  private checkDecision(gate: Types.Gate, input: Types.DecideGateInput): void {
    this.checkChoice(gate, input);
    this.checkUiDecision(gate, input);
    this.checkBudgetDecision(gate, input);
  }

  private checkChoice(gate: Types.Gate, { status, pull_requests }: Types.DecideGateInput): void {
    const { id, kind }: Types.Gate = gate;

    if (!pull_requests) return;

    if (!this.isCodeReview(gate)) {
      throw new BadRequestError(
        `Gate '${id}' is a ${kind} gate; pull requests can only be chosen at a code_review gate`,
      );
    }

    if (!this.isApprovedStatus(status))
      throw new BadRequestError('Pull requests can only be chosen with an approval');

    if (isEmpty(pull_requests)) {
      throw new BadRequestError(
        'Choose at least one pull request, or leave pull_requests out to approve all of them',
      );
    }
  }

  // NOTE: under the ticket's lock and before the first write, so a lost race is still a 409 and a 400 saves nothing
  private async checkSplit(
    model: TicketsModel,
    gate: Types.Gate,
    input: Types.DecideGateInput,
  ): Promise<void> {
    const isSent: boolean = this.isSplitSent(input);

    if (isSent) this.checkSplitPlace(gate, input);

    if (!this.isPlanApproval(gate.kind) || !this.isApprovedStatus(input.status)) return;

    const parts: Types.PlanPart[] = await this.readProposedParts(model, gate.ticket_id);
    const hasParts: boolean = !isEmpty(parts);

    if (hasParts && !isSent) {
      throw new BadRequestError(
        "The plan has tasks: say with 'split' whether to split the ticket or build it as one",
      );
    }

    if (!hasParts && isSent) throw new BadRequestError('The plan has no tasks; leave split out');
  }

  private isSplitSent({ split }: Types.DecideGateInput): boolean {
    const isSent: boolean = split !== undefined;

    return isSent;
  }

  private checkSplitPlace({ id, kind }: Types.Gate, { status }: Types.DecideGateInput): void {
    if (!this.isPlanApproval(kind)) {
      throw new BadRequestError(
        `Gate '${id}' is a ${kind} gate; split can only be sent at a plan_approval gate`,
      );
    }

    if (!this.isApprovedStatus(status))
      throw new BadRequestError('Split can only be sent with an approval');
  }

  // NOTE: only a plan sent back takes the line comments along; approved or rejected, they stay unsent
  private sendsComments(kind: Types.GateKind, status: Types.GateDecision): boolean {
    const sends: boolean = this.isPlanApproval(kind) && this.isChangesRequested(status);

    return sends;
  }

  private isPlanApproval(kind?: Types.GateKind): boolean {
    const planApproval: boolean = kind === 'plan_approval';

    return planApproval;
  }

  // NOTE: the comment is all the next build learns of what is wrong with the screens
  private checkUiDecision(
    { id, kind }: Types.Gate,
    { status, comment = Constants.Common.EMPTY_STRING }: Types.DecideGateInput,
  ): void {
    if (!this.isUiCheck(kind) || !this.isChangesRequested(status)) return;

    const text: string = comment.trim();

    if (!text) throw new BadRequestError(`Gate '${id}' needs a comment that says what to change`);
  }

  private isUiCheck(kind?: Types.GateKind): boolean {
    const uiCheck: boolean = kind === 'ui_check';

    return uiCheck;
  }

  // NOTE: a budget gate holds a run that has not started, so there is nothing for an agent to change
  private checkBudgetDecision({ id, kind }: Types.Gate, { status }: Types.DecideGateInput): void {
    if (!this.isBudget(kind)) return;

    if (this.isChangesRequested(status)) {
      throw new BadRequestError(
        `Gate '${id}' is a budget gate; it can only be approved or rejected`,
      );
    }
  }

  private isChangesRequested(status: Types.GateStatus): boolean {
    const changesRequested: boolean = status === 'changes_requested';

    return changesRequested;
  }

  // NOTE: the gate's ticket, locked, while the gate is still the one it waits at
  private async lockGateTicket(
    model: TicketsModel,
    { id: gateId, ticket_id }: Types.Gate,
  ): Promise<Types.PipelineTicket> {
    const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(ticket_id, false);

    // NOTE: the ticket was deleted since the gate was read, and its gates with it
    if (!ticket) throw new NotFoundError(`Gate '${gateId}' does not exist`);

    if (!this.isOpenGate(ticket, gateId))
      throw new ConflictError(`Gate '${gateId}' was already decided`);

    return ticket;
  }

  private isOpenGate(ticket: Types.PipelineTicket, gateId: string): boolean {
    const openGate: boolean = ticket.gate?.id === gateId;

    return openGate;
  }

  // NOTE: with its delivery in one transaction, the ticket locked first: a redelivery is a no-op
  async mergedOnGitHub(context: RequestContext, merged: Types.MergedDelivery): Promise<void> {
    const applied: Types.Applied | undefined = await this.ticketsModel.transaction(
      async (model) => {
        const isNew: boolean = await model.saveDelivery(
          Constants.GitHub.PROVIDER,
          merged.delivery_id,
        );

        if (!isNew) {
          logger.info({ context }, 'Ignored a GitHub delivery already applied');

          return undefined;
        }

        const merging: Types.Applied | undefined = await this.recordPullRequest(
          model,
          context,
          merged,
        );

        return merging;
      },
    );

    if (applied) await this.afterCommit(context, applied);
  }

  // NOTE: only a pull request of a ticket still open counts
  private async recordPullRequest(
    model: TicketsModel,
    context: RequestContext,
    merged: Types.MergedPullRequest,
  ): Promise<Types.Applied | undefined> {
    const log: Record<string, unknown> = {
      context,
      repo: merged.repository,
      number: merged.number,
    };

    const held: Types.HeldPullRequest | undefined = await this.lockPullRequestTicket(model, merged);

    if (!held) {
      logger.info(log, 'Ignored a merged pull request of no open ticket');

      return undefined;
    }

    const pulls: PullRequestRow[] = await model.listPullRequests(held.ticket.id);
    const applied: Types.Applied | undefined = await this.finishWhenAllMerged(
      model,
      context,
      held,
      pulls,
      merged,
    );

    return applied;
  }

  // NOTE: records the merge; the ticket waits until every pull request it has is merged
  private async finishWhenAllMerged(
    model: TicketsModel,
    context: RequestContext,
    { ticket, pull }: Types.HeldPullRequest,
    pulls: PullRequestRow[],
    merged: Types.MergedPullRequest,
  ): Promise<Types.Applied | undefined> {
    await model.setMerged(pull.id);

    const unmerged: PullRequestRow[] = pulls.filter((p) => p.id !== pull.id && !this.isMerged(p));

    if (!isEmpty(unmerged)) {
      logger.info(
        { ...this.logFields(context, ticket), unmerged: unmerged.length, of: pulls.length },
        'Merged a pull request; the ticket has more to merge',
      );

      return undefined;
    }

    const applied: Types.Applied | undefined = await this.finishMerged(
      model,
      context,
      ticket,
      merged,
    );

    return applied;
  }

  // NOTE: the pull request and its ticket, locked, unless the ticket is done or cancelled
  private async lockPullRequestTicket(
    model: TicketsModel,
    merged: Types.MergedPullRequest,
  ): Promise<Types.HeldPullRequest | undefined> {
    const pull: PullRequestRow | undefined = await model.getPullRequest(
      merged.repository,
      merged.number,
    );

    if (!pull) return undefined;

    const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(
      pull.ticket_id,
      false,
    );
    // NOTE: read again under the lock: a run of another ticket may have taken it meanwhile
    const moved: boolean = await this.hasMoved(model, pull);

    // NOTE: recurses once: a pull request moves only off an ended ticket, to a live one it stays on
    if (moved) {
      const relocked: Types.HeldPullRequest | undefined = await this.lockPullRequestTicket(
        model,
        merged,
      );

      return relocked;
    }

    // NOTE: at deploy everything is merged: the hook reports a merge forge made or the sweep already saw
    if (!ticket || this.isClosed(ticket) || this.isDeploy(ticket.station)) return undefined;

    const held: Types.HeldPullRequest = { ticket, pull };

    return held;
  }

  private async hasMoved(model: TicketsModel, pull: PullRequestRow): Promise<boolean> {
    const current: PullRequestRow | undefined = await model.getPullRequest(
      pull.repository,
      pull.number,
    );

    const moved: boolean = current?.ticket_id !== pull.ticket_id;

    return moved;
  }

  // NOTE: a state that cannot take it is logged, not refused, or GitHub shows the delivery failed
  private async finishMerged(
    model: TicketsModel,
    context: RequestContext,
    ticket: Types.PipelineTicket,
    { merged_by }: Types.MergedPullRequest,
  ): Promise<Types.Applied | undefined> {
    const input: Types.PipelineInput = { type: 'merged' };
    const { state }: Types.BudgetedState = await this.readState(model, ticket);
    const fits: Types.Transition | undefined = this.transition(state, input);

    if (!fits) {
      logger.warn(
        { ...this.logFields(context, ticket), status: ticket.status, station: ticket.station },
        'Refused a pull request merged on GitHub that the ticket cannot take',
      );

      return undefined;
    }

    const decidedBy: string = this.toDecidedBy(merged_by);

    if (this.isClosedByMerge(ticket.gate))
      await this.closeGate(model, ticket.gate.id, { status: 'approved' }, decidedBy);

    const applied: Types.Applied = await this.apply(model, context, ticket, input);

    return applied;
  }

  // NOTE: the gates a ticket the merge fits can wait at, at build or review
  private isClosedByMerge(gate?: Types.OpenGate): gate is Types.OpenGate {
    const closed: boolean =
      this.isUiCheck(gate?.kind) || this.isCodeReview(gate) || this.isBudgetGate(gate);

    return closed;
  }

  private isCodeReview(gate?: Types.OpenGate): gate is Types.OpenGate {
    const codeReview: boolean = gate?.kind === 'code_review';

    return codeReview;
  }

  private isBudgetGate(gate?: Types.OpenGate): gate is Types.OpenGate {
    const budget: boolean = !!gate && this.isBudget(gate.kind);

    return budget;
  }

  // NOTE: github:<login>, or github alone when GitHub names no one
  private toDecidedBy(login: string | null): string {
    const decidedBy: string = login
      ? `${Constants.GitHub.DECIDED_BY_PREFIX}${login}`
      : Constants.GitHub.PROVIDER;

    return decidedBy;
  }

  private isCancelled(ticket: Pick<Types.TicketState, 'status'>): boolean {
    const cancelled: boolean = ticket.status === 'cancelled';

    return cancelled;
  }

  // NOTE: status ready saves it to the backlog, ready at intake, until a person starts it
  async create(ctx: Context, input: Types.CreateTicketInput): Promise<Types.Ticket> {
    const context: RequestContext = ctx.context;
    const userId: string = ctx.get(Constants.Headers.X_USER_ID) || Constants.Tickets.NO_USER_ID;

    this.requireApprover(ctx, this.pipeline, 'set the risk to', input.risk);

    const organization: string = this.toOrganization(input);
    const fields: Types.CreateTicketInput = { ...input, organization };

    this.checkRepositories(organization, input.repositories);

    const applied: Types.Applied = await this.ticketsModel.transaction(async (model) => {
      const saved: Types.Applied = await this.saveNew(model, context, fields, userId);

      return saved;
    });

    await this.afterCommit(context, applied);

    return applied.ticket;
  }

  private async saveNew(
    model: TicketsModel,
    context: RequestContext,
    input: Types.CreateTicketInput,
    userId: string,
  ): Promise<Types.Applied> {
    // NOTE: the links are rows of their own, so the ticket's row is made without them
    const { waits_for, start_anyway, ...fields }: Types.CreateTicketInput = input;
    const { status = 'in_progress' }: Types.CreateTicketInput = fields;
    const created: Types.PipelineTicket = await model.create(fields, userId, this.pipeline);
    const waitsFor: Types.LinkedTicket[] = waits_for
      ? await this.saveWaits(model, created.id, waits_for, userId)
      : [];

    if (this.isReady(status)) {
      const saved: Types.Applied = this.toBacklog(context, created, waitsFor);

      return saved;
    }

    if (!start_anyway) this.checkWaits(waitsFor);

    const started: Types.Applied = await this.apply(model, context, created, { type: 'created' });

    return started;
  }

  // NOTE: a ticket just saved has no runs, so no cost, gates, pull requests or artifacts, no ticket waits for it, and nothing to call out to
  private toBacklog(
    context: RequestContext,
    created: Types.PipelineTicket,
    waitsFor: Types.LinkedTicket[],
  ): Types.Applied {
    // NOTE: the pipeline copy stays in the database; the ticket shows only its reference
    const { copy: _copy, checks_rounds: _rounds, ...fields }: Types.PipelineTicket = created;
    const ticket: Types.Ticket = {
      ...fields,
      runs: [],
      gates: [],
      pull_requests: [],
      artifacts: [],
      waits_for: waitsFor,
      waited_for_by: [],
      cost_usd: 0,
    };

    const saved: Types.Applied = { ticket, requested: [], actions: [] };
    const log: Types.LogFields = this.logFields(context, ticket);

    logger.info(log, 'Saved a ticket to the backlog');

    return saved;
  }

  // NOTE: one transaction under the ticket's lock: a refused status change saves none of the edits
  async update(ctx: Context, input: Types.UpdateTicketInput): Promise<Types.Ticket> {
    const context: RequestContext = ctx.context;

    const updated: Types.UpdatedTicket = await this.ticketsModel.transaction(async (model) => {
      const result: Types.UpdatedTicket = await this.updateLocked(model, ctx, input);
      const ticket: Types.Ticket = await this.withParts(model, result.ticket);
      const shown: Types.UpdatedTicket = { ...result, ticket };

      return shown;
    });

    this.logUpdate(context, updated.previous, input);

    if (updated.applied) await this.afterCommit(context, updated.applied);

    if (this.isResume(input)) await this.startParts(context, updated.ticket.id);

    return updated.ticket;
  }

  private isResume({ parts_paused }: Types.UpdateTicketInput): boolean {
    const resume: boolean = parts_paused === false;

    return resume;
  }

  private async updateLocked(
    model: TicketsModel,
    ctx: Context,
    input: Types.UpdateTicketInput,
  ): Promise<Types.UpdatedTicket> {
    const context: RequestContext = ctx.context;
    const ticketId: string = ctx.params.id;
    const userId: string = ctx.get(Constants.Headers.X_USER_ID);
    const { status, waits_for, start_anyway, ...edit }: Types.UpdateTicketInput = input;
    const locked: Types.PipelineTicket = await this.lockTicket(model, ticketId);
    const ticket: Types.PipelineTicket = this.isStart(locked, status)
      ? await this.restamp(ctx, model, locked, edit)
      : locked;

    await this.checkUpdate(ctx, model, ticket, edit);

    if (waits_for) await this.updateWaits(model, ticket, waits_for, userId);

    // NOTE: after the links, so a start sent with new ones is judged by those
    if (!start_anyway) await this.checkStart(model, ticket, status);

    // NOTE: written first, so a start's run and its station.requested read the edits
    const written: Types.Ticket = await model.update(ticketId, edit);
    const edited: Types.PipelineTicket = { ...ticket, ...edit };
    const applied: Types.Applied | undefined = await this.changeStatus(
      model,
      context,
      edited,
      userId,
      status,
    );

    const saved: Types.Ticket = await this.readAfterStatus(model, edit, written, applied);
    const result: Types.UpdatedTicket = { ticket: saved, applied, previous: ticket };

    return result;
  }

  private isStart(ticket: Types.PipelineTicket, status?: Types.SettableStatus): boolean {
    const starts: boolean = !!status && this.isInProgress(status) && this.isBacklog(ticket);

    return starts;
  }

  // NOTE: a ticket may wait in the backlog across releases, so it starts on the loaded pipeline, not on the one it
  // was saved under. A task of an epic keeps its copy: its plan was approved under it
  private async restamp(
    ctx: Context,
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    { risk = ticket.risk }: Types.TicketEdit,
  ): Promise<Types.PipelineTicket> {
    if (ticket.parent_id || ticket.copy.config === this.pipeline.config) return ticket;

    const level: Types.RiskLevel = ticket.risk?.level ?? Constants.UNSET_RISK;

    // NOTE: else work that was saved when a person had to approve it could merge without one. By the risk it starts
    // with, as the same request may raise it to one with gates
    if (!this.isUngated(ticket.copy, level)) {
      this.requireApprover(ctx, this.pipeline, 'start a ticket with risk', risk);
    }

    await model.setPipeline(ticket.id, this.pipeline);

    const restamped: Types.PipelineTicket = { ...ticket, copy: this.pipeline };

    return restamped;
  }

  // NOTE: checkEdit first, as it refuses a done or cancelled ticket
  private async checkUpdate(
    ctx: Context,
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    edit: Types.TicketEdit,
  ): Promise<void> {
    this.checkEdit(ticket, edit);
    this.checkUngated(ctx, ticket.copy, edit, ticket.risk);

    await this.checkPause(model, ticket.id, edit);
  }

  private async checkPause(
    model: TicketsModel,
    ticketId: string,
    { parts_paused }: Types.TicketEdit,
  ): Promise<void> {
    if (parts_paused === undefined) return;

    const isEpic: boolean = await model.hasParts(ticketId);

    if (!isEpic) {
      throw new ConflictError(`Ticket '${ticketId}' has no parts; only an epic can be paused`);
    }
  }

  private async updateWaits(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    refs: string[],
    userId: string,
  ): Promise<void> {
    if (!this.isBacklog(ticket)) {
      throw new ConflictError(
        `Ticket '${ticket.id}' is ${ticket.status}; what it waits for can change only in the backlog`,
      );
    }

    await this.saveWaits(model, ticket.id, refs, userId);
  }

  // NOTE: only of a backlog ticket: trying a stopped one again never warns
  private async checkStart(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    status?: Types.SettableStatus,
  ): Promise<void> {
    if (!this.isStart(ticket, status)) return;

    const waitsFor: Types.LinkedTicket[] = await model.listWaitsFor(ticket.id);

    this.checkWaits(waitsFor);
  }

  // NOTE: the tickets are read without a lock: at worst the warning shows once too often
  private checkWaits(waitsFor: Types.LinkedTicket[]): void {
    const unfinished: Types.LinkedTicket[] = waitsFor.filter((ticket) => !this.isDone(ticket));

    if (isEmpty(unfinished)) return;

    const text: string = toWaitText(unfinished);
    const message: string = `The ticket was not started, as it waits for others: ${text}`;

    throw new ConflictError(message, undefined, { unfinished });
  }

  // NOTE: replaces the whole list, and answers it in key order
  private async saveWaits(
    model: TicketsModel,
    ticketId: string,
    refs: string[],
    userId: string,
  ): Promise<Types.LinkedTicket[]> {
    const found: Types.LinkedTicket[] = await model.findLinked(refs);
    const missing: string | undefined = refs.find(
      (ref) => !found.some((ticket) => this.isNamed(ticket, ref)),
    );

    const ids: string[] = found.map(({ id }) => id);

    if (missing) throw new BadRequestError(`Ticket '${missing}' does not exist`);

    if (ids.includes(ticketId)) throw new BadRequestError('A ticket cannot wait for itself');

    await this.replaceWaits(model, ticketId, ids, userId);

    return found;
  }

  // NOTE: the foreign key makes Postgres refuse a ticket that was deleted since it was found
  private async replaceWaits(
    model: TicketsModel,
    ticketId: string,
    waitsForIds: string[],
    userId: string,
  ): Promise<void> {
    try {
      await model.replaceWaits(ticketId, waitsForIds, userId);
    } catch (err: unknown) {
      if (isForeignKeyViolation(err)) {
        throw new BadRequestError('A ticket to wait for does not exist anymore');
      }

      throw err;
    }
  }

  // NOTE: by its key or its id, in either case
  private isNamed({ id, key }: Types.LinkedTicket, ref: string): boolean {
    const named: boolean = key === ref.toUpperCase() || id === ref.toLowerCase();

    return named;
  }

  // NOTE: who changed which fields; a changed risk with its old and new level, as lowering it skips gates
  private logUpdate(
    context: RequestContext,
    previous: Types.PipelineTicket,
    input: Types.UpdateTicketInput,
  ): void {
    const { risk }: Types.UpdateTicketInput = input;
    const fields: string[] = Object.keys(input);
    const riskChange: Record<string, unknown> | undefined = risk && {
      risk_from: previous.risk?.level,
      risk_to: risk.level,
      risk_reason: risk.reason,
    };

    const log: Types.LogFields = this.logFields(context, previous);

    logger.info({ ...log, fields, ...riskChange }, 'A person updated a ticket');
  }

  // NOTE: a status change moves the ticket and its rank: a rank sent is written again, else it is read once
  private async readAfterStatus(
    model: TicketsModel,
    { rank }: Types.TicketEdit,
    written: Types.Ticket,
    applied?: Types.Applied,
  ): Promise<Types.Ticket> {
    if (!applied) return written;

    if (this.isSent(rank)) {
      const ranked: Types.Ticket = await model.setRank(written.id, rank);

      return ranked;
    }

    const read: Types.Ticket | undefined = await model.getById(written.id);
    const saved: Types.Ticket = read ?? written;

    return saved;
  }

  private isSent(rank?: number): rank is number {
    const sent: boolean = rank !== undefined;

    return sent;
  }

  private async lockTicket(model: TicketsModel, ticketId: string): Promise<Types.PipelineTicket> {
    const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, false);

    if (!ticket) throw new NotFoundError(`Ticket '${ticketId}' does not exist`);

    return ticket;
  }

  // NOTE: lowering the risk needs a reason; a done or cancelled ticket takes only a new rank
  private checkEdit(ticket: Types.PipelineTicket, edit: Types.TicketEdit): void {
    const { rank: _rank, ...fields }: Types.TicketEdit = edit;
    const names: string[] = Object.keys(fields);
    const editsClosed: boolean = this.isClosed(ticket) && !isEmpty(names);

    if (editsClosed) {
      throw new ConflictError(
        `Ticket '${ticket.id}' is ${ticket.status}; only its rank can change`,
      );
    }

    this.checkRisk(ticket, edit.risk);
    this.checkRepositories(ticket.organization, edit.repositories);
  }

  private checkUngated(
    ctx: Context,
    pipeline: Pipeline,
    edit: Types.TicketEdit,
    current?: Types.Risk,
  ): void {
    const { risk = current }: Types.TicketEdit = edit;
    // NOTE: the reason too: it says why nobody has to approve the ticket
    const isRiskNew: boolean = risk?.level !== current?.level || risk?.reason !== current?.reason;
    const isWorkChanged: boolean = Constants.Tickets.WORK_FIELDS.some((field) => field in edit);

    if (isRiskNew) this.requireApprover(ctx, pipeline, 'set the risk to', risk);
    else if (isWorkChanged) this.checkWork(ctx, pipeline, risk);
  }

  // NOTE: the work is what a ticket asks for, and the artifacts its agents read
  private checkWork(ctx: Context, pipeline: Pipeline, risk?: Types.Risk): void {
    this.requireApprover(ctx, pipeline, 'change the work of a ticket with risk', risk);
  }

  // NOTE: a risk that opens no gate merges without a person, so setting it, or the work under it, needs risks:ungate
  private requireApprover(
    ctx: Context,
    pipeline: Pipeline,
    change: string,
    risk?: Types.Risk,
  ): void {
    const level: Types.RiskLevel = risk?.level ?? Constants.UNSET_RISK;

    if (!this.isUngated(pipeline, level) || can(ctx.state.user, 'risks:ungate')) return;

    const { role }: Actor = ctx.state.user;
    const message: string = `Your role, ${role}, cannot ${change} ${level}: nobody would approve the ticket before it merges`;

    throw new ForbiddenError(message);
  }

  // NOTE: by the gates forge opens: a pipeline may list others, which no ticket waits at
  private isUngated(pipeline: Pipeline, level: Types.RiskLevel): boolean {
    const { planApproval, codeReview }: Types.RiskPipeline = this.pipelineOf(pipeline, level);
    const ungated: boolean = !planApproval && !codeReview;

    return ungated;
  }

  // NOTE: an unset risk counts as UNSET_RISK, so setting a lower one is lowering it
  private checkRisk(ticket: Types.PipelineTicket, risk?: Types.Risk): void {
    if (!risk || risk.reason) return;

    const current: Types.RiskLevel = ticket.risk?.level ?? Constants.UNSET_RISK;

    if (this.isHigher(current, risk.level)) {
      throw new BadRequestError(
        `Lowering the risk from ${current} to ${risk.level} needs a reason`,
      );
    }
  }

  private async changeStatus(
    model: TicketsModel,
    context: RequestContext,
    ticket: Types.PipelineTicket,
    userId: string,
    status?: Types.SettableStatus,
  ): Promise<Types.Applied | undefined> {
    switch (status) {
      case undefined:
        return undefined;
      case 'in_progress': {
        const input: Types.PersonInput = this.isStopped(ticket)
          ? { type: 'retried', refused: this.isRefused(ticket) }
          : { type: 'created' };

        const applied: Types.Applied = await this.apply(model, context, ticket, input);

        return applied;
      }
      case 'cancelled': {
        const applied: Types.Applied = await this.cancel(model, context, ticket, userId);

        return applied;
      }
      default: {
        const unhandled: never = status;

        return unhandled;
      }
    }
  }

  // NOTE: failed, or waiting for a person with no gate to decide; one at a gate moves by its decision
  private isStopped(ticket: Types.PipelineTicket): boolean {
    const isStuck: boolean = this.isWaiting(ticket.status) && !ticket.gate;
    const stopped: boolean = this.isFailed(ticket.status) || isStuck;

    return stopped;
  }

  // NOTE: a review that succeeded and still left the ticket stopped did not approve
  private isRefused({ station, runs }: Types.PipelineTicket): boolean {
    const last: Types.Run | undefined = runs.at(-1);
    const refused: boolean =
      this.isReview(station) && !!last && this.isReview(last.station) && this.isSucceeded(last);

    return refused;
  }

  // NOTE: like a rejected gate; the Applied it answers has a stale gate and runs, read only by afterCommit
  private async cancel(
    model: TicketsModel,
    context: RequestContext,
    ticket: Types.PipelineTicket,
    userId: string,
  ): Promise<Types.Applied> {
    // NOTE: the merge calls GitHub outside the lock; a cancel then would leave merged code on a cancelled ticket
    if (this.isMergePending(ticket)) {
      throw new ConflictError(
        `Ticket '${ticket.id}' is merging; it cannot be cancelled until the merge ends`,
      );
    }

    const applied: Types.Applied = await this.apply(model, context, ticket, { type: 'cancelled' });
    const open: Types.Run | undefined = this.findOpenRun(ticket);
    const ended: Types.RunReport = { status: 'failed', reason: Constants.RunReasons.CANCELLED };

    if (ticket.gate) await this.closeGate(model, ticket.gate.id, { status: 'rejected' }, userId);

    // NOTE: saveRun, so the cancelled run gets its finished time like any run that ends
    if (open) await this.saveRun(model, ticket, open, ended);

    return applied;
  }

  // NOTE: under the ticket's lock; only requested -> running -> ended and requested -> ended change anything
  async reportRun(ctx: Context, body: Types.RunReportBody): Promise<Types.Recorded> {
    const context: RequestContext = ctx.context;
    const { id: ticketId, run_id: runId }: Record<string, string> = ctx.params;
    const log: Record<string, unknown> = { context, ticket_id: ticketId, run_id: runId };
    const report: Types.RunReport = this.toReport(body, log);
    const artifactIds: string[] = this.readArtifactIds(body);

    const recorded: Types.Recorded = await this.ticketsModel.transaction(async (model) => {
      const ticket: Types.PipelineTicket = await this.lockTicket(model, ticketId);
      const run: Types.Run | undefined = this.findRun(ticket, runId);

      if (!run) throw new NotFoundError(`Run '${runId}' does not exist`);

      // NOTE: forge's own post to Slack: a report from outside would end it early, or post it twice
      if (this.isDeploy(run.station))
        throw new ConflictError(`Run '${runId}' is forge's own; it takes no report`);

      const result: Types.Recorded = await this.record(
        model,
        context,
        ticket,
        run,
        report,
        artifactIds,
      );

      return result;
    });

    if (recorded.applied) await this.afterCommit(context, recorded.applied);

    if (recorded.late) await this.closeLatePullRequests(context, recorded.late);

    return recorded;
  }

  // NOTE: without the ticket's lock or a transaction, so events never wait on a report. The flag goes first, so no
  // event exists without it; when the insert then fails, the pod sends the batch again
  async saveRunEvents(ctx: Context, { events }: Types.RunEventBatch): Promise<void> {
    const { id: ticketId, run_id: runId }: Record<string, string> = ctx.params;
    const log: Types.RunLog = await this.getRunLog(ticketId, runId);
    const now: number = Date.now();

    if (this.isLogClosed(log, now))
      throw new ConflictError(`Run '${runId}' ended too long ago to take events`);

    const rows: RunEventRow[] = events.map((event) => this.toEventRow(runId, event, now));

    if (!log.has_events) await this.ticketsModel.markHasEvents(runId);

    await this.ticketsModel.insertRunEvents(rows);
  }

  // NOTE: `has_events` with no data is a log the sweep deleted; without it the run never had one
  async getRunEvents(ctx: Context, { after }: Types.RunEventFilters): Promise<Types.RunEventList> {
    const { id: ticketId, run_id: runId }: Record<string, string> = ctx.params;
    const { has_events }: Types.RunLog = await this.getRunLog(ticketId, runId);
    const data: Types.RunEvent[] = await this.ticketsModel.listRunEvents(runId, after);
    const list: Types.RunEventList = { data, has_events, kept_days: env.RUN_EVENTS_TTL_DAYS };

    return list;
  }

  private async getRunLog(ticketId: string, runId: string): Promise<Types.RunLog> {
    const log: Types.RunLog | undefined = await this.ticketsModel.getRunLog(ticketId, runId);

    if (!log) throw new NotFoundError(`Run '${runId}' does not exist`);

    return log;
  }

  private isLogClosed({ finished }: Types.RunLog, now: number): boolean {
    const isClosed: boolean = finished !== null && now - finished > Constants.Runs.EVENTS_GRACE_MS;

    return isClosed;
  }

  // NOTE: never later than forge's clock, so a pod whose clock is ahead cannot keep an event past its days
  private toEventRow(
    runId: string,
    { seq, time, type, text }: Types.RunEvent,
    now: number,
  ): RunEventRow {
    const sent: number = Date.parse(time);
    const created: number = Math.min(sent, now);
    const row: RunEventRow = { run_id: runId, seq, type, text: stripNul(text), created };

    return row;
  }

  // NOTE: fails overdue runs as if their pod reported failed, so the retry rules apply, and deletes old run events;
  // safe on replicas
  async sweep(): Promise<void> {
    const now: number = Date.now();
    const mergeCutoff: number = now - env.RUN_MERGE_TIMEOUT;
    const eventsCutoff: number = now - env.RUN_EVENTS_TTL_DAYS * Constants.Time.DAY_MS;

    await this.sweepRuns(now);
    await this.sweepMerges(mergeCutoff);
    await this.sweepParts();
    // NOTE: last, so a delete that fails never holds up overdue runs, merges or the tasks of epics
    await this.ticketsModel.deleteRunEvents(eventsCutoff);
  }

  private async sweepRuns(now: number): Promise<void> {
    const cutoffs: Types.Cutoffs = {
      requested: await this.getRequestedCutoff(now),
      requestedOnPlan: now - env.RUN_REQUESTED_TIMEOUT,
      running: now - env.RUN_RUNNING_TIMEOUT,
      posting: now - Constants.Slack.POST_OVERDUE_MS,
    };

    const overdue: Types.OverdueRun[] = await this.ticketsModel.listOverdueRuns(cutoffs);

    // NOTE: sequential on purpose: each run takes its ticket's lock
    for (const run of overdue) {
      if (this.closing) return;

      const context: RequestContext = {
        [Constants.Headers.X_REQUEST_ID]: randomUUID(),
        ticket_id: run.ticket_id,
      };

      try {
        const changed: boolean = await this.timeOut(context, run, cutoffs);

        if (changed) logger.warn({ context, run_id: run.id }, 'Failed a run that timed out');
      } catch (err) {
        logger.error({ err: toLoggable(err), context, run_id: run.id }, 'Failed to time out a run');
      }
    }
  }

  // NOTE: undefined while the budget holds requested runs: the controller holds their messages, and failing them would strand their tickets
  private async getRequestedCutoff(now: number): Promise<number | undefined> {
    const held: boolean = await this.isRequestedHeld(now);
    const cutoff: number = now - env.RUN_REQUESTED_TIMEOUT;
    const requested: number | undefined = held ? undefined : cutoff;

    return requested;
  }

  // NOTE: a budget that cannot be read holds them, as the controller waits when it gets no answer
  private async isRequestedHeld(now: number): Promise<boolean> {
    try {
      const held: boolean = await this.budgetService.isHeld(now);

      return held;
    } catch (err) {
      logger.error({ err: toLoggable(err) }, 'Failed to read the budget; holding requested runs');

      return true;
    }
  }

  // NOTE: each skips a tick while its last one still runs; GitHub's apart, so a slow GitHub holds up no overdue run
  startSweep(): void {
    this.sweepTimer = setInterval((): void => {
      this.sweeping ??= this.tick(() => this.sweep()).finally(() => {
        this.sweeping = undefined;
      });

      this.sweepingGitHub ??= this.tick(() => this.sweepGitHub()).finally(() => {
        this.sweepingGitHub = undefined;
      });
    }, env.RUN_SWEEP_INTERVAL);
  }

  // NOTE: merges first, so a ticket merged by hand finishes instead of waiting for its checks
  private async sweepGitHub(): Promise<void> {
    await this.sweepMerged();
    await this.sweepReviews();
    await this.sweepChecks();
  }

  // NOTE: a sweep that is still running stops at its next run, and resolves this once it has
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.sweepTimer);

    await Promise.all([this.sweeping, this.sweepingGitHub]);

    // NOTE: a loop, as a post that fails starts its second one
    while (this.posting.size) await Promise.all(this.posting);

    logger.info('Stopped the run timeout sweep');
  }

  private async tick(sweep: () => Promise<void>): Promise<void> {
    try {
      await sweep();
    } catch (err) {
      logger.error({ err: toLoggable(err) }, 'Run timeout sweep failed');
    }
  }

  // NOTE: SKIP LOCKED, so a live report never waits on the sweep; incomplete, so it never fails the ticket
  private async timeOut(
    context: RequestContext,
    overdue: Types.OverdueRun,
    cutoffs: Types.Cutoffs,
  ): Promise<boolean> {
    const report: Types.RunReport = this.toTimeoutReport();

    const recorded: Types.Recorded | undefined = await this.ticketsModel.transaction(
      async (model) => {
        const ticket: Types.PipelineTicket | undefined = await model.getByIdForUpdate(
          overdue.ticket_id,
          true,
        );

        if (!ticket) return undefined;

        const run: Types.Run | undefined = this.findRun(ticket, overdue.id);

        if (!this.isOverdue(cutoffs, run)) return undefined;

        const result: Types.Recorded = await this.record(
          model,
          context,
          ticket,
          run,
          report,
          [],
          'incomplete',
        );

        return result;
      },
    );

    if (recorded?.applied) await this.afterCommit(context, recorded.applied);

    const changed: boolean = recorded?.changed ?? false;

    return changed;
  }

  private toTimeoutReport(): Types.RunReport {
    const report: Types.RunReport = { status: 'failed', reason: Constants.RunReasons.TIMEOUT };

    return report;
  }

  // NOTE: countsAs overrides the ended status the retry rules see, for a timeout
  private async record(
    model: TicketsModel,
    context: RequestContext,
    ticket: Types.PipelineTicket,
    run: Types.Run,
    received: Types.RunReport,
    artifactIds: string[],
    countsAs?: Types.EndedRunStatus,
  ): Promise<Types.Recorded> {
    const log: Record<string, unknown> = {
      ...this.logFields(context, ticket),
      run_id: run.id,
      stored: run.status,
      reported: received.status,
    };

    const reported: Types.RunReport = this.settlePayer(run, received);

    if (this.isIgnored(ticket, run, reported, log)) {
      const ignored: Types.Recorded = await this.ignore(model, ticket, run, reported, log);

      return ignored;
    }

    const withIds: Types.RunReport = await this.saveArtifacts(model, ticket, reported, artifactIds);
    const checked: Types.CheckedReport = await this.checkReport(model, ticket, run, withIds, log);
    const updated: Types.Run = await this.saveRun(model, ticket, run, checked.report);
    const resource: Types.RunResource = this.toResource(ticket.id, updated, checked.report);
    const recorded: Types.Recorded = { run: resource, changed: true };
    const { status }: Types.RunReport = checked.report;

    // NOTE: a run still going when its ticket was merged ends on the run row; the ticket stays done
    if (!this.isEnded(status) || this.isDone(ticket)) return recorded;

    const ended: Types.EndedRun = { run: updated, checked, status: countsAs ?? status };
    const applied: Types.Applied = await this.moveOn(model, context, ticket, ended);
    const moved: Types.Recorded = { ...recorded, applied };

    return moved;
  }

  // NOTE: only a run on the plan says why it could not pay; what such a run would have cost is not money spent
  private settlePayer(run: Types.Run, reported: Types.RunReport): Types.RunReport {
    const { fallback_reason: _reason, ...paid }: Types.RunReport = reported;

    if (!this.isPaidByPlan(run)) return paid;

    // NOTE: an older controller or agent ignores the run code and spends on LiteLLM
    if (hasGateway() && reported.cost_usd && !run.token_given)
      return { ...paid, paid_by: 'gateway' };

    const { cost_usd: _cost, ...free }: Types.RunReport = reported;

    return free;
  }

  private async markPlan(
    model: TicketsModel,
    { id }: Types.PipelineTicket,
    run: Types.Run,
  ): Promise<void> {
    const problem: AiProblem | undefined = this.toProblem(run.fallback_reason);

    if (!this.isPaidByPlan(run) || (!problem && !this.isSucceeded(run))) return;

    const provider: AiProvider = Constants.AiCredentials.PLAN_PROVIDER;
    const before: number = run.started ?? run.created;
    const planProblem: Types.PlanProblem = { provider, before, problem: problem ?? null };

    await model.savePlanProblem(id, planProblem);
  }

  // NOTE: one time, read under the ticket's lock, so started and finished match modified
  private async saveRun(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    run: Types.Run,
    report: Types.RunReport,
  ): Promise<Types.Run> {
    const now: number = Date.now();
    const timed: Types.RunReport = { ...report, ...this.toTimes(report.status, now) };
    const updated: Types.Run = await model.updateRun(run.id, timed, now);

    await this.markPlan(model, ticket, updated);

    return updated;
  }

  // NOTE: only the first succeeded report of a build the cancel ended; its output is kept so a repeat skips it
  private async findLate(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    { run, outcome }: Types.StoredRun,
    reported: Types.RunReport,
    log: object,
  ): Promise<Types.LatePullRequests | undefined> {
    const isLateBuild: boolean =
      this.isBuild(run.station) &&
      this.isEndedByCancel(outcome) &&
      !this.hasLateOutput(outcome) &&
      this.isSucceeded(reported);

    if (!isLateBuild) return undefined;

    const output: Record<string, unknown> = reported.output ?? {};
    const reportedPulls: Types.ReportedPullRequest[] | undefined = this.readPullRequests(reported);

    await model.saveLateOutput(run.id, output);

    if (!reportedPulls) {
      logger.warn(log, 'A cancelled build reported an output forge cannot read; closed nothing');
    }

    const pulls: Types.ReportedPullRequest[] = await this.listLatePulls(
      model,
      ticket,
      reportedPulls,
    );
    const late: Types.LatePullRequests = { ticket, pulls, output };

    return late;
  }

  // NOTE: the output of the first late report, kept so a repeat closes nothing
  private hasLateOutput({ output }: Types.RunOutcome): boolean {
    const has: boolean = output !== undefined && output !== null;

    return has;
  }

  private isEndedByCancel({ reason }: Types.RunOutcome): boolean {
    const cancelled: boolean = reason === Constants.RunReasons.CANCELLED;

    return cancelled;
  }

  // NOTE: those in the ticket's repositories that no live ticket holds
  private async listLatePulls(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    reported: Types.ReportedPullRequest[] = [],
  ): Promise<Types.ReportedPullRequest[]> {
    const repositories: Set<string> = this.repositoriesOf(ticket);
    const inRepositories: Types.ReportedPullRequest[] = reported.filter(({ repository }) =>
      repositories.has(repository.toLowerCase()),
    );

    if (isEmpty(inRepositories)) return inRepositories;

    const held: PullRequestRow[] = await model.listHeldByLiveTickets(ticket.id, inRepositories);
    const pulls: Types.ReportedPullRequest[] = inRepositories.filter(
      (pull) => !held.some((row) => isSamePullRequest(pull, row)),
    );

    return pulls;
  }

  // NOTE: best effort after the commit
  private async closeLatePullRequests(
    context: RequestContext,
    { ticket, pulls }: Types.LatePullRequests,
  ): Promise<void> {
    const log: Types.LogFields = this.logFields(context, ticket);

    for (const pull of pulls) {
      await this.closeOwned(log, pull, 'error');
    }
  }

  // NOTE: forge closes only what it would merge: open, from the repo itself, opened by the App
  private async closeOwned(
    log: object,
    pull: Types.ReportedPullRequest,
    level: 'warn' | 'error' = 'warn',
  ): Promise<void> {
    const { repository, number, url }: Types.ReportedPullRequest = pull;
    const pullLog: object = { ...log, repo: repository, number, url };
    const refusal: string | undefined = await this.readRefusal(pullLog, pull);

    if (refusal) {
      logger.warn({ ...pullLog, refusal }, 'Did not close a pull request forge would not merge');

      return;
    }

    logger.info(pullLog, 'Closing a pull request');
    await this.closeOne(pullLog, pull, level);
  }

  // NOTE: a read that fails is a refusal, so nothing is closed on a guess
  private async readRefusal(
    log: object,
    { repository, number }: Types.PullRequestKey,
  ): Promise<string | undefined> {
    try {
      const remote: GitHubPullRequest = await this.github
        .of(repository)
        .getPullRequest(repository, number);

      const refusal: string | undefined = await this.findPullRefusal(remote);

      return refusal;
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ ...log, error }, 'Failed to read a pull request');

      return error;
    }
  }

  // NOTE: an ignored report answers the run as it is stored, with any pull requests it opened too late
  private async ignore(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    run: Types.Run,
    reported: Types.RunReport,
    log: object,
  ): Promise<Types.Recorded> {
    const stored: Types.RunOutcome = await model.getRunOutcome(run.id);
    const late: Types.LatePullRequests | undefined = await this.findLate(
      model,
      ticket,
      { run, outcome: stored },
      reported,
      log,
    );

    const filled: Types.Run = await this.fillRun(model, run, reported);
    const outcome: Types.RunOutcome = { ...stored, ...(late && { output: late.output }) };
    const resource: Types.RunResource = this.toResource(ticket.id, filled, outcome);
    const ignored: Types.Recorded = { run: resource, changed: false, ...(late && { late }) };

    return ignored;
  }

  // NOTE: a report that came too late or repeated its status still keeps its job_name and usage (GM-034)
  private async fillRun(
    model: TicketsModel,
    run: Types.Run,
    reported: Types.RunReport,
  ): Promise<Types.Run> {
    const fields: Types.LateFields = this.toLateFields(reported);
    const sent: unknown[] = Object.values(fields).filter((value) => value !== undefined);

    if (isEmpty(sent)) return run;

    const filled: Types.Run = await model.fillRun(run.id, fields);

    return filled;
  }

  // NOTE: a field the report did not send stays undefined, which the model leaves out of the update
  private toLateFields(reported: Types.RunReport): Types.LateFields {
    const { job_name, paid_by, model, input_tokens, output_tokens }: Types.RunReport = reported;
    const { reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd }: Types.RunReport =
      reported;

    const fields: Types.LateFields = {
      job_name,
      paid_by,
      model,
      input_tokens,
      output_tokens,
      reasoning_tokens,
      cache_read_tokens,
      cache_write_tokens,
      cost_usd,
    };

    return fields;
  }

  // NOTE: saved before the run is updated, so its stored output document carries the artifacts' ids
  private async saveArtifacts(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    reported: Types.RunReport,
    artifactIds: string[],
  ): Promise<Types.RunReport> {
    const saved: Types.RunArtifact[] = await this.saveRunArtifacts(model, ticket.id, artifactIds);
    const withIds: Types.RunReport = this.withArtifactIds(reported, saved);

    return withIds;
  }

  // NOTE: the output document with each item of result.artifacts as attached: its id, type and name
  private withArtifactIds(reported: Types.RunReport, saved: Types.RunArtifact[]): Types.RunReport {
    const { output = {} }: Types.RunReport = reported;
    const { result }: Record<string, unknown> = output;

    if (isEmpty(saved) || !isDocument(result)) return reported;

    const withIds: Types.RunReport = {
      ...reported,
      output: { ...output, result: { ...result, artifacts: saved } },
    };

    return withIds;
  }

  // NOTE: a run that ended moves its ticket on, once what its output carries is saved
  private async moveOn(
    model: TicketsModel,
    context: RequestContext,
    ticket: Types.PipelineTicket,
    { run, checked, status }: Types.EndedRun,
  ): Promise<Types.Applied> {
    const log: Types.LogFields = this.logFields(context, ticket);
    const withRun: Types.PipelineTicket = this.withRun(ticket, run);
    const current: Types.PipelineTicket = await this.saveOutput(model, log, withRun, run, checked);
    const facts: Types.ReviewFacts = await this.readReviewFacts(model, current, run);

    const input: Types.RunEndedInput = {
      type: 'run_ended',
      station: run.station,
      status,
      failures: this.countFailures(current.runs, run),
      verdicts: checked.verdicts,
      ...facts,
    };

    const applied: Types.Applied = await this.apply(
      model,
      context,
      current,
      input,
      checked.report.reason,
    );

    return applied;
  }

  // NOTE: what onReviewed needs beyond the verdicts, read under the ticket's lock
  private async readReviewFacts(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    run: Types.Run,
  ): Promise<Types.ReviewFacts> {
    if (!isSucceededReview(run)) return {};

    const unchecked: boolean = await this.hasUnchecked(model, ticket.id);
    const canFixReview: boolean = await this.canFixReview(model, ticket);
    const facts: Types.ReviewFacts = { unchecked, canFixReview };

    return facts;
  }

  private async canFixReview(
    model: TicketsModel,
    { id, runs }: Types.PipelineTicket,
  ): Promise<boolean> {
    const gates: Types.Gate[] = await model.listGates(id, 'code_review');
    const rounds: number = countReviewRounds(runs, gates);
    const canFix: boolean = rounds < env.REVIEW_MAX_ROUNDS;

    return canFix;
  }

  // NOTE: also one forge never read, of a build before it read checks
  private async hasUnchecked(model: TicketsModel, ticketId: string): Promise<boolean> {
    const pulls: PullRequestRow[] = await model.listPullRequests(ticketId);
    const unchecked: boolean = this.toUnmerged(pulls).some(
      ({ checks_status }) => checks_status !== 'passed',
    );

    return unchecked;
  }

  // NOTE: an ended report is the output document and its error the reason; a succeeded run has none
  private toReport(body: Types.RunReportBody, log: object): Types.RunReport {
    const { status, error, job_name = Constants.Common.EMPTY_STRING }: Types.RunReportBody = body;
    const jobName: string = stripNul(job_name);
    const errorText: string = error ?? Constants.Common.EMPTY_STRING;
    const reason: string = stripNul(errorText).slice(0, Constants.Runs.MAX_REASON_LENGTH);
    const hasEnded: boolean = this.isEnded(status);
    const keepsReason: boolean = hasEnded && !this.isSucceeded(body) && Boolean(reason);
    const usage: Types.RunUsage = this.readUsage(body, log);

    const report: Types.RunReport = {
      status,
      ...(hasEnded && {
        output: stripNulFromDocument(body),
        ...usage,
        ...this.readFallbackReason(body),
      }),
      ...(keepsReason && { reason }),
      ...(jobName && { job_name: jobName }),
    };

    return report;
  }

  // NOTE: a value forge does not know is skipped, never a 400, so a run's work is not lost over it
  private readFallbackReason({
    fallback_reason,
  }: Types.RunReportBody): Pick<Types.RunReport, 'fallback_reason'> {
    const reason: FallbackReason | undefined = FALLBACK_REASONS.find(
      (known) => known === fallback_reason,
    );

    return reason ? { fallback_reason: reason } : {};
  }

  // NOTE: forge's clock: a recorded running report is always the run's first, as a repeat is ignored
  private toTimes(status: Types.RunReport['status'], now: number): Types.RunTimes {
    const times: Types.RunTimes = this.isEnded(status) ? { finished: now } : { started: now };

    return times;
  }

  // NOTE: a bad field is skipped, never a 400, so a run's work is not lost over its cost (running: 400)
  private readUsage({ status, usage }: Types.RunReportBody, log: object): Types.RunUsage {
    if (usage === undefined) return {};

    if (!this.isEnded(status)) throw new BadRequestError('A running report cannot have usage');

    const reported: Record<string, unknown> = isDocument(usage) ? usage : {};

    const columns: Types.RunUsage = {
      ...this.readModel(reported.model),
      input_tokens: this.readTokenCount(reported.input_tokens),
      output_tokens: this.readTokenCount(reported.output_tokens),
      reasoning_tokens: this.readTokenCount(reported.reasoning_tokens),
      cache_read_tokens: this.readTokenCount(reported.cache_read_tokens),
      cache_write_tokens: this.readTokenCount(reported.cache_write_tokens),
      cost_usd: this.readCost(reported.cost),
    };

    this.warnSkippedUsage(log, usage, reported, columns);

    return columns;
  }

  private readModel(value: unknown): Pick<Types.RunUsage, 'model'> {
    const model: string =
      typeof value === 'string' ? stripNul(value) : Constants.Common.EMPTY_STRING;
    const fits: boolean = Boolean(model) && model.length <= Constants.Runs.MAX_MODEL_LENGTH;

    return fits ? { model } : {};
  }

  // NOTE: a whole number a JavaScript number holds exactly, as the bigint columns are read in number mode
  private readTokenCount(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;

    return value;
  }

  // NOTE: bounded so it fits numeric(12, 6); a larger cost would make the insert fail
  private readCost(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;

    if (value < 0 || value > Constants.Runs.MAX_COST_USD) return undefined;

    return value;
  }

  // NOTE: names the skipped fields only; their values come from the agent and may be large
  private warnSkippedUsage(
    log: object,
    usage: unknown,
    reported: Record<string, unknown>,
    columns: Types.RunUsage,
  ): void {
    const kept: Record<string, unknown> = { ...columns, cost: columns.cost_usd };
    const badFields: string[] = Constants.Runs.USAGE_FIELDS.filter(
      (field) => reported[field] !== undefined && kept[field] === undefined,
    );
    const skipped: string[] = isDocument(usage) ? badFields : ['usage'];

    if (isEmpty(skipped)) return;

    logger.warn({ ...log, skipped }, 'Skipped usage fields that do not fit');
  }

  // NOTE: swagger cannot tie a result to status, so a running report with result.artifacts is a 400 here
  private readArtifactIds({ status, result }: Types.RunReportBody): string[] {
    const { data }: ZodSafeParseResult<Types.ReportedArtifacts> =
      Types.reportedArtifactsSchema.safeParse(result);

    const isRunningWithArtifacts: boolean = !this.isEnded(status) && Boolean(data?.artifacts);

    if (isRunningWithArtifacts) {
      throw new BadRequestError('A running report cannot have result.artifacts');
    }

    const { artifacts = [] }: Types.ReportedArtifacts = data ?? {};
    const ids: string[] = artifacts.map(({ id }) => id);

    return ids;
  }

  // NOTE: a repeat is a quiet no-op; a report on an ended run or a cancelled ticket a logged one
  private isIgnored(
    ticket: Types.PipelineTicket,
    run: Types.Run,
    reported: Types.RunReport,
    log: object,
  ): boolean {
    const isTooLate: boolean = this.isCancelled(ticket) || this.isEnded(run.status);

    if (this.isSameStatus(run, reported)) return true;

    if (isTooLate)
      logger.warn(log, 'Ignored a report on a run that ended or a ticket that was cancelled');

    return isTooLate;
  }

  // NOTE: still requested or running past its timeout, as read under the lock
  private isOverdue(cutoffs: Types.Cutoffs, run?: Types.Run): run is Types.Run {
    if (!run) return false;

    const cutoff: number | undefined = this.isPaidByPlan(run)
      ? cutoffs.requestedOnPlan
      : cutoffs.requested;

    const isRequestedOverdue: boolean = this.isRequested(run) && this.isCreatedBefore(run, cutoff);
    const runningCutoff: number = this.isDeploy(run.station) ? cutoffs.posting : cutoffs.running;
    const isRunningOverdue: boolean =
      this.isRunning(run) && this.isRunModifiedBefore(run, runningCutoff);
    const isOverdue: boolean = isRequestedOverdue || isRunningOverdue;

    return isOverdue;
  }

  private findRun(ticket: Types.PipelineTicket, runId: string): Types.Run | undefined {
    const run: Types.Run | undefined = ticket.runs.find(({ id }) => id === runId);

    return run;
  }

  // NOTE: the ticket with `run` in place of its stored copy
  private withRun(ticket: Types.PipelineTicket, run: Types.Run): Types.PipelineTicket {
    const runs: Types.Run[] = ticket.runs.map((stored) => (stored.id === run.id ? run : stored));
    const current: Types.PipelineTicket = { ...ticket, runs };

    return current;
  }

  // NOTE: each field listed, so a field added to Run reaches the API only when chosen here
  private toResource(
    ticketId: string,
    run: Types.Run,
    outcome: Types.RunOutcome,
  ): Types.RunResource {
    const { id, station, attempt, status, cost_usd, job_name, usage }: Types.Run = run;
    const { paid_by, fallback_reason, created, modified }: Types.Run = run;
    const reported: Types.RunReportedFields = this.toReportedFields(outcome);
    const times: Types.RunTimeFields = this.toTimeFields(run);

    const resource: Types.RunResource = {
      id,
      ticket_id: ticketId,
      station,
      attempt,
      status,
      ...reported,
      ...(job_name && { job_name }),
      ...(cost_usd !== undefined && { cost_usd }),
      ...(paid_by && { paid_by }),
      ...(fallback_reason && { fallback_reason }),
      ...(usage && { usage }),
      ...times,
      created: new Date(created).toISOString(),
      modified: new Date(modified).toISOString(),
    };

    return resource;
  }

  // NOTE: `error` is the stored reason; `result` and `summary` come from the output document
  private toReportedFields({ output, reason }: Types.RunOutcome): Types.RunReportedFields {
    const result: unknown = output?.result;
    const summary: unknown = output?.summary;

    const fields: Types.RunReportedFields = {
      ...(reason && { error: reason }),
      ...(isDocument(result) && { result }),
      ...(isString(summary) && summary && { summary }),
    };

    return fields;
  }

  private toTimeFields({ started, finished }: Types.Run): Types.RunTimeFields {
    const times: Types.RunTimeFields = {
      ...(started !== undefined && { started: new Date(started).toISOString() }),
      ...(finished !== undefined && { finished: new Date(finished).toISOString() }),
    };

    return times;
  }

  // NOTE: the station's unsuccessful runs in a row; after one the plan could not pay for LiteLLM always gets its turn, or without a gateway the ticket stops
  private countFailures(runs: Types.Run[], ended: Types.Run): number {
    const unpaid: number = hasGateway() ? 0 : Constants.Runs.NO_RETRY;

    if (this.isUnpaid(ended)) return unpaid;

    const history: Types.Run[] = runs
      .filter((run) => run.station === ended.station && !this.isUnpaid(run))
      .toSorted((a, b) => b.attempt - a.attempt);

    const lastSuccess: number = history.findIndex((run) => this.isSucceeded(run));
    const neverSucceeded: boolean = this.isMissing(lastSuccess);
    const failures: number = neverSucceeded ? history.length : lastSuccess;

    return failures;
  }

  // NOTE: written before the ticket moves, as the transition reads the raised risk and the next run the repositories
  private async saveOutput(
    model: TicketsModel,
    log: Types.LogFields,
    ticket: Types.PipelineTicket,
    run: Types.Run,
    { pullRequests, risk, repositories }: Types.CheckedReport,
  ): Promise<Types.PipelineTicket> {
    if (pullRequests) await this.savePullRequests(model, log, run, pullRequests);

    const raised: Types.PipelineTicket = await this.raiseRisk(model, ticket, risk);
    const current: Types.PipelineTicket = await this.setRepositories(model, raised, repositories);

    return current;
  }

  private async setRepositories(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    repositories?: string[],
  ): Promise<Types.PipelineTicket> {
    if (!repositories) return ticket;

    await model.updateRepositories(ticket.id, repositories);

    const updated: Types.PipelineTicket = { ...ticket, repositories };

    return updated;
  }

  // NOTE: one an ended ticket held moves to this run; a live ticket's was refused in checkCode
  private async savePullRequests(
    model: TicketsModel,
    log: Types.LogFields,
    run: Types.Run,
    reported: Types.ReportedPullRequest[],
  ): Promise<void> {
    const taken: PullRequestRow[] = await model.upsertPullRequests(log.ticket_id, run.id, reported);

    for (const { repository, number, ticket_id } of taken) {
      logger.warn(
        { ...log, repo: repository, number, from_ticket_id: ticket_id },
        'Moved a pull request an ended ticket held to this one',
      );
    }
  }

  // NOTE: agents only raise risk and a person lowers it; an unset risk already counts as the highest
  private async raiseRisk(
    model: TicketsModel,
    ticket: Types.PipelineTicket,
    risk?: Types.Risk,
  ): Promise<Types.PipelineTicket> {
    if (!risk || !ticket.risk || !this.isHigher(risk.level, ticket.risk.level)) return ticket;

    await model.updateRisk(ticket.id, risk);

    const raised: Types.PipelineTicket = { ...ticket, risk };

    return raised;
  }

  // NOTE: forge's own raise and the agent's, whichever is higher; the first on a tie
  private higherRisk(first?: Types.Risk, second?: Types.Risk): Types.Risk | undefined {
    if (!first || !second) return first ?? second;

    const higher: Types.Risk = this.isHigher(second.level, first.level) ? second : first;

    return higher;
  }

  private isHigher(level: Types.RiskLevel, than: Types.RiskLevel): boolean {
    const higher: boolean = Types.RISK_LEVELS.indexOf(level) > Types.RISK_LEVELS.indexOf(than);

    return higher;
  }

  private isEnded(status: Types.RunStatus): status is Types.EndedRunStatus {
    const endedStatuses: readonly Types.RunStatus[] = Types.ENDED_RUN_STATUSES;
    const ended: boolean = endedStatuses.includes(status);

    return ended;
  }

  private isPlan(station: Types.Station): boolean {
    const plan: boolean = station === 'plan';

    return plan;
  }

  private hasPlanApproval(gates: string[]): boolean {
    const has: boolean = gates.includes('plan_approval');

    return has;
  }

  private hasUiCheck(gates: string[]): boolean {
    const has: boolean = gates.includes('ui_check');

    return has;
  }

  private hasCodeReview(gates: string[]): boolean {
    const has: boolean = gates.includes('code_review');

    return has;
  }

  private isBuild(station: Types.Station): boolean {
    const build: boolean = station === 'build';

    return build;
  }

  // NOTE: saved and not started yet
  private isBacklog({ status, station }: Types.TicketState): boolean {
    const backlog: boolean = this.isReady(status) && this.isIntake(station);

    return backlog;
  }

  private isIntake(station: Types.Station): boolean {
    const intake: boolean = station === 'intake';

    return intake;
  }

  private isReady(status: Types.TicketStatus): boolean {
    const ready: boolean = status === 'ready';

    return ready;
  }

  private isFailed(status: Types.RunStatus | Types.TicketStatus): boolean {
    const failed: boolean = status === 'failed';

    return failed;
  }

  private isRequested({ status }: Pick<Types.Run, 'status'>): boolean {
    const requested: boolean = status === 'requested';

    return requested;
  }

  private isRunning({ status }: Types.Run): boolean {
    const running: boolean = status === 'running';

    return running;
  }

  private isApprove(verdict: Types.JudgedVerdict): boolean {
    const approve: boolean = verdict === 'approve';

    return approve;
  }

  private isOpenGateAction({ type }: Types.PipelineAction): boolean {
    const opensGate: boolean = type === 'open_gate';

    return opensGate;
  }

  // NOTE: findIndex answers -1 when nothing matches
  private isMissing(index: number): boolean {
    const missing: boolean = index === -1;

    return missing;
  }

  private isAtStation(state: Types.PipelineState, station: Types.Station): boolean {
    const atStation: boolean = state.station === station;

    return atStation;
  }

  private canRetry(state: Types.PipelineState, failures: number): boolean {
    const retries: boolean = failures < state.maxAttempts;

    return retries;
  }

  // NOTE: the report repeats the status the run already has
  private isSameStatus(run: Types.Run, reported: Types.RunReport): boolean {
    const same: boolean = run.status === reported.status;

    return same;
  }

  // NOTE: never while requested runs are held, which leaves their cutoff undefined
  private isCreatedBefore(run: Types.Run, cutoff: number | undefined): boolean {
    const before: boolean = isNumber(cutoff) && run.created < cutoff;

    return before;
  }

  private isRunModifiedBefore(run: Types.Run, cutoff: number): boolean {
    const before: boolean = run.modified < cutoff;

    return before;
  }
}
