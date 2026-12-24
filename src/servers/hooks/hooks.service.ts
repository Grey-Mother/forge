import { pullRequestEventSchema, PullRequestEvent } from './hooks.types';
import { MergedPullRequest } from '../tickets/tickets.types';
import { TicketsService } from '../tickets/tickets.service';
import { RequestContext } from '../../middlewares/context';
import { Headers, GitHub } from '../../helpers/constants';
import { ownerOf } from '../../helpers/utils';
import { logger } from '../../helpers/logger';
import { ZodSafeParseResult } from 'zod';
import { Context } from 'koa';

export class HooksService {
  constructor(private readonly ticketsService: TicketsService) {}

  // NOTE: only a merged pull request moves a ticket; every other event is answered and ignored
  async receiveGitHub(ctx: Context): Promise<void> {
    const event: string = ctx.get(Headers.X_GITHUB_EVENT);

    if (!this.isPullRequestEvent(event)) {
      logger.info({ context: ctx.context, event }, 'Ignored a GitHub event');

      return;
    }

    await this.receivePullRequest(ctx);
  }

  // NOTE: an unreadable pull_request event is a warn: it may be a merge nobody will redeliver
  private async receivePullRequest(ctx: Context): Promise<void> {
    const context: RequestContext = ctx.context;
    const parsed: ZodSafeParseResult<PullRequestEvent> = pullRequestEventSchema.safeParse(
      ctx.request.body,
    );

    if (!parsed.success) {
      logger.warn(
        { context, issues: parsed.error.issues },
        'Ignored an unreadable pull_request event',
      );

      return;
    }

    const { action, pull_request }: PullRequestEvent = parsed.data;

    if (!this.isClosed(action) || !pull_request.merged) {
      logger.info({ context, action }, 'Ignored a pull request that was not merged');

      return;
    }

    const merged: MergedPullRequest = this.toMerged(ctx, parsed.data);

    if (!this.isSignedFor(ctx, merged)) {
      logger.warn(
        { context, repo: merged.repository, number: merged.number },
        "Ignored a merged pull request of an organization the delivery's App is not for",
      );

      return;
    }

    await this.ticketsService.mergedOnGitHub(context, merged);
  }

  // NOTE: one organization's webhook secret must never move a ticket of another
  private isSignedFor(ctx: Context, { repository }: MergedPullRequest): boolean {
    const organizations: string[] = ctx.state.signedFor ?? [];
    const signed: boolean = organizations.includes(ownerOf(repository));

    return signed;
  }

  private isPullRequestEvent(event: string): boolean {
    const isPullRequest: boolean = event === GitHub.HOOK_EVENT;

    return isPullRequest;
  }

  private isClosed(action: string): boolean {
    const closed: boolean = action === GitHub.HOOK_ACTION;

    return closed;
  }

  private toMerged(
    ctx: Context,
    { pull_request, repository }: PullRequestEvent,
  ): MergedPullRequest {
    const merged: MergedPullRequest = {
      delivery_id: ctx.get(Headers.X_GITHUB_DELIVERY),
      repository: repository.full_name,
      number: pull_request.number,
      merged_by: pull_request.merged_by?.login ?? null,
    };

    return merged;
  }
}
