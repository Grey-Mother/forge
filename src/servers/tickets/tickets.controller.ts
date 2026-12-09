import {
  CreateTicketInput,
  RunReportBody,
  TicketFilters,
  createTicketSchema,
  runReportSchema,
  ticketFiltersSchema,
} from './tickets.types';
import { Recorded, TicketsOrchestrator } from './tickets.orchestrator';
import { Headers } from '../../helpers/constants';
import { TicketsService } from './tickets.service';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class TicketsController {
  constructor(
    private readonly ticketsService: TicketsService,
    private readonly orchestrator: TicketsOrchestrator,
  ) {}

  async createTicket(ctx: Context): Promise<void> {
    const input: CreateTicketInput = createTicketSchema.parse(ctx.request.body);
    const userId: string = ctx.get(Headers.X_USER_ID);

    ctx.body = await this.orchestrator.create(ctx.context, input, userId);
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

  async getRunInput(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getRunInput(ctx.state.ticket, ctx.params.run_id);
    ctx.status = HttpStatusCodes.OK;
  }

  // A running report carries nothing else; an ended one is the run's output document.
  async reportRun(ctx: Context): Promise<void> {
    const body: RunReportBody = runReportSchema.parse(ctx.request.body);
    const { status, error } = body;

    const { run }: Recorded = await this.orchestrator.reportRun(
      ctx.context,
      ctx.params.id,
      ctx.params.run_id,
      {
        status,
        ...(status !== 'running' && { output: body }),
        ...(error && { reason: error }),
      },
    );

    ctx.body = run;
    ctx.status = HttpStatusCodes.OK;
  }
}
