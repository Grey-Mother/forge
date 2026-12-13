import { CreateTicketInput, Recorded, RunReport, RunReportBody } from './tickets.types';
import { createTicketSchema, isEnded, runReportSchema } from './tickets.types';
import { ReportedArtifacts, reportedArtifactsSchema } from './tickets.types';
import { AttachArtifactInput, attachArtifactSchema } from './tickets.types';
import { stripNul, stripNulFromDocument } from '../../helpers/utils';
import { TicketFilters, ticketFiltersSchema } from './tickets.types';
import { CreateArtifactInput } from '../artifacts/artifacts.types';
import { AttachedArtifact, RunReported } from './tickets.types';
import { TicketsOrchestrator } from './tickets.orchestrator';
import { BadRequestError } from '../../helpers/errors';
import { TicketsService } from './tickets.service';
import HttpStatusCodes from 'http-status-codes';
import { Runs } from '../../helpers/constants';
import { ZodSafeParseResult } from 'zod';
import { Context } from 'koa';

export class TicketsController {
  constructor(
    private readonly ticketsService: TicketsService,
    private readonly orchestrator: TicketsOrchestrator,
  ) {}

  async createTicket(ctx: Context): Promise<void> {
    const input: CreateTicketInput = createTicketSchema.parse(ctx.request.body);

    ctx.body = await this.orchestrator.create(ctx, input);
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

  async getRunInput(ctx: Context): Promise<void> {
    ctx.body = await this.ticketsService.getRunInput(ctx);
    ctx.status = HttpStatusCodes.OK;
  }

  async reportRun(ctx: Context): Promise<void> {
    const body: RunReportBody = runReportSchema.parse(ctx.request.body);
    const report: RunReport = this.toReport(body);

    const { run, artifacts }: Recorded = await this.orchestrator.reportRun(ctx, report);
    const reported: RunReported = { ...run, artifacts };

    ctx.body = reported;
    ctx.status = HttpStatusCodes.OK;
  }

  /**
   * A running report carries nothing else. An ended one is the run's output document, and its error
   * the run's reason, cut to Runs.MAX_REASON_LENGTH; a succeeded run has no reason. U+0000 is
   * dropped from both, since Postgres cannot store it. Its `result.artifacts` are passed on to be
   * saved; on a running report they are a 400.
   */
  private toReport(body: RunReportBody): RunReport {
    const { status, error } = body;
    const reason: string = stripNul(error ?? '').slice(0, Runs.MAX_REASON_LENGTH);
    const hasEnded: boolean = isEnded(status);
    const keepsReason: boolean = hasEnded && status !== 'succeeded' && reason.length > 0;
    const artifacts: CreateArtifactInput[] | undefined = this.readArtifacts(body, hasEnded);

    const report: RunReport = {
      status,
      ...(hasEnded && { output: stripNulFromDocument(body) }),
      ...(keepsReason && { reason }),
      ...(artifacts && { artifacts }),
    };

    return report;
  }

  // NOTE: swagger validated the items but cannot state a rule between `status` and `result`
  private readArtifacts(body: RunReportBody, hasEnded: boolean): CreateArtifactInput[] | undefined {
    const { result }: RunReportBody = body;
    const parsed: ZodSafeParseResult<ReportedArtifacts> = reportedArtifactsSchema.safeParse(result);
    const artifacts: CreateArtifactInput[] | undefined = parsed.data?.artifacts;
    const isUnreadable: boolean = !parsed.success && this.namesArtifacts(result);
    const isRunningWithArtifacts: boolean = !hasEnded && this.hasArtifacts(artifacts);

    // NOTE: swagger rejects these first; this keeps artifacts from being dropped quietly if the two drift apart
    if (isUnreadable) throw new BadRequestError('result.artifacts is not valid');

    if (isRunningWithArtifacts) {
      throw new BadRequestError('A running report cannot have result.artifacts');
    }

    return artifacts;
  }

  // NOTE: a result that is not an object, or has no `artifacts` key, carries none and may be anything
  private namesArtifacts(result: unknown): boolean {
    return typeof result === 'object' && result !== null && 'artifacts' in result;
  }

  private hasArtifacts(artifacts?: CreateArtifactInput[]): boolean {
    return artifacts !== undefined;
  }
}
