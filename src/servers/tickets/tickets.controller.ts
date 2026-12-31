import { aiProviderSchema, AiProviderInput } from '../ai-credentials/ai-credentials.types';
import { TicketsService } from './tickets.service';
import HttpStatusCodes from 'http-status-codes';
import * as Types from './tickets.types';
import { Context } from 'koa';

export class TicketsController {
  constructor(private readonly ticketsService: TicketsService) {}

  async createTicket(ctx: Context): Promise<void> {
    const input: Types.CreateTicketInput = Types.createTicketSchema.parse(ctx.request.body);

    ctx.body = await this.ticketsService.create(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  async listTickets(ctx: Context): Promise<void> {
    const filters: Types.TicketFilters = Types.ticketFiltersSchema.parse(ctx.query);

    ctx.body = await this.ticketsService.listTickets(ctx, filters);
    ctx.status = HttpStatusCodes.OK;
  }

  async getTicketById(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getTicket(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async updateTicket(ctx: Context): Promise<void> {
    const input: Types.UpdateTicketInput = Types.updateTicketSchema.parse(ctx.request.body);

    ctx.body = await this.ticketsService.update(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }

  async deleteTicketById(ctx: Context): Promise<void> {
    ctx.context.ticket_id = ctx.params.id;

    await this.ticketsService.deleteTicketById(ctx.params.id);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }

  async attachArtifact(ctx: Context): Promise<void> {
    const input: Types.AttachArtifactInput = Types.attachArtifactSchema.parse(ctx.request.body);

    ctx.context.ticket_id = ctx.params.id;
    ctx.context.artifact_id = input.id;

    const { artifact, created }: Types.AttachedArtifact = await this.ticketsService.attachArtifact(
      ctx,
      input,
    );

    ctx.body = artifact;
    ctx.status = created ? HttpStatusCodes.CREATED : HttpStatusCodes.OK;
  }

  async detachArtifact(ctx: Context): Promise<void> {
    ctx.context.ticket_id = ctx.params.id;
    ctx.context.artifact_id = ctx.params.artifact_id;

    await this.ticketsService.detachArtifact(ctx);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }

  async getRunInstructions(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getRunInstructions(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  listRuns(ctx: Context): void {
    const filters: Types.RunFilters = Types.runFiltersSchema.parse(ctx.query);

    ctx.body = this.ticketsService.listRuns(ctx, filters);
    ctx.status = HttpStatusCodes.OK;
  }

  async listControllerRuns(ctx: Context): Promise<void> {
    const filters: Types.ControllerRunFilters = Types.controllerRunFiltersSchema.parse(ctx.query);

    ctx.body = await this.ticketsService.listControllerRuns(filters);
    ctx.status = HttpStatusCodes.OK;
  }

  async listPlanComments(ctx: Context): Promise<void> {
    const filters: Types.PlanCommentFilters = Types.planCommentFiltersSchema.parse(ctx.query);

    ctx.body = await this.ticketsService.listPlanComments(ctx, filters);
    ctx.status = HttpStatusCodes.OK;
  }

  async createPlanComment(ctx: Context): Promise<void> {
    const input: Types.CreatePlanCommentInput = Types.createPlanCommentSchema.parse(
      ctx.request.body,
    );

    ctx.body = await this.ticketsService.createPlanComment(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  async updatePlanComment(ctx: Context): Promise<void> {
    const input: Types.UpdatePlanCommentInput = Types.updatePlanCommentSchema.parse(
      ctx.request.body,
    );

    ctx.body = await this.ticketsService.updatePlanComment(ctx, input);
    ctx.status = HttpStatusCodes.OK;
  }

  async deletePlanComment(ctx: Context): Promise<void> {
    await this.ticketsService.deletePlanComment(ctx);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }

  async getRunAiCredential(ctx: Context): Promise<void> {
    const { provider }: AiProviderInput = aiProviderSchema.parse(ctx.params);

    ctx.body = await this.ticketsService.getRunAiCredential(ctx, provider);
    ctx.status = HttpStatusCodes.OK;
  }

  async getRunMcpServers(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getRunMcpServers(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async getRun(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getRun(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async getRunEvents(ctx: Context): Promise<void> {
    const filters: Types.RunEventFilters = Types.runEventFiltersSchema.parse(ctx.query);

    ctx.body = await this.ticketsService.getRunEvents(ctx, filters);
    ctx.status = HttpStatusCodes.OK;
  }

  async reportRun(ctx: Context): Promise<void> {
    const body: Types.RunReportBody = Types.runReportSchema.parse(ctx.request.body);
    const { run }: Types.Recorded = await this.ticketsService.reportRun(ctx, body);

    ctx.body = run;
    ctx.status = HttpStatusCodes.OK;
  }

  async saveRunEvents(ctx: Context): Promise<void> {
    const batch: Types.RunEventBatch = Types.runEventBatchSchema.parse(ctx.request.body);

    await this.ticketsService.saveRunEvents(ctx, batch);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }
}
