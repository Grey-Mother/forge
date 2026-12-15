import { attachArtifactSchema, ticketFiltersSchema, createTicketSchema } from './tickets.types';
import { AttachedArtifact, RunReportBody, TicketFilters, Recorded } from './tickets.types';
import { AttachArtifactInput, CreateTicketInput, runReportSchema } from './tickets.types';
import { TicketsService } from './tickets.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class TicketsController {
  constructor(private readonly ticketsService: TicketsService) {}

  async createTicket(ctx: Context): Promise<void> {
    const input: CreateTicketInput = createTicketSchema.parse(ctx.request.body);

    ctx.body = await this.ticketsService.create(ctx, input);
    ctx.status = HttpStatusCodes.CREATED;
  }

  async listTickets(ctx: Context): Promise<void> {
    const filters: TicketFilters = ticketFiltersSchema.parse(ctx.query);

    ctx.body = await this.ticketsService.listTickets(ctx, filters);
    ctx.status = HttpStatusCodes.OK;
  }

  getTicketById(ctx: Context): void {
    ctx.body = ctx.state.ticket;
    ctx.status = HttpStatusCodes.OK;
  }

  async deleteTicketById(ctx: Context): Promise<void> {
    ctx.context.ticket_id = ctx.params.id;

    await this.ticketsService.deleteTicketById(ctx.params.id);

    ctx.status = HttpStatusCodes.NO_CONTENT;
  }

  async attachArtifact(ctx: Context): Promise<void> {
    const input: AttachArtifactInput = attachArtifactSchema.parse(ctx.request.body);

    ctx.context.ticket_id = ctx.params.id;
    ctx.context.artifact_id = input.id;

    const { artifact, created }: AttachedArtifact = await this.ticketsService.attachArtifact(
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

  async getPipeline(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getPipeline(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async getRunPrompt(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getRunPrompt(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async reportRun(ctx: Context): Promise<void> {
    const body: RunReportBody = runReportSchema.parse(ctx.request.body);
    const { run }: Recorded = await this.ticketsService.reportRun(ctx, body);

    ctx.body = run;
    ctx.status = HttpStatusCodes.OK;
  }
}
