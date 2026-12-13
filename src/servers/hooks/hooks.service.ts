import { pullRequestEventSchema, PullRequestEvent } from './hooks.types';
import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import { MergedPullRequest } from '../tickets/tickets.types';
import { GitHub, Headers } from '../../helpers/constants';
import { logger } from '../../helpers/logger';
import { ZodSafeParseResult } from 'zod';
import { Context } from 'koa';

export class HooksService {
  constructor(private readonly orchestrator: TicketsOrchestrator) {}

  // NOTE: only a merged pull request moves a ticket; every other event is answered and ignored
  async receiveGitHub(ctx: Context): Promise<void> {
    const event: string = ctx.get(Headers.X_GITHUB_EVENT);

    if (!this.isPullRequestEvent(event)) {
      logger.info({ context: ctx.context, event }, 'Ignored a GitHub event');

      return;
    }

    await this.receivePullRequest(ctx);
  }

  /**
   * A pull_request event forge cannot read is logged at warn: it may be a merge, and GitHub shows
   * the delivery as answered, so nobody would redeliver it.
   */
  private async receivePullRequest(ctx: Context): Promise<void> {
    const { context } = ctx;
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

    const { action, pull_request } = parsed.data;

    if (!this.isClosed(action) || !pull_request.merged) {
      logger.info({ context, action }, 'Ignored a pull request that was not merged');

      return;
    }

    const merged: MergedPullRequest = this.toMerged(ctx, parsed.data);

    await this.orchestrator.mergedOnGitHub(context, merged);
  }

  private isPullRequestEvent(event: string): boolean {
    return event === GitHub.HOOK_EVENT;
  }

  private isClosed(action: string): boolean {
    return action === GitHub.HOOK_ACTION;
  }

  private toMerged(
    ctx: Context,
    { pull_request, repository }: PullRequestEvent,
  ): MergedPullRequest {
    const merged: MergedPullRequest = {
      delivery_id: ctx.get(Headers.X_GITHUB_DELIVERY),
      repo: repository.full_name,
      number: pull_request.number,
      merged_by: pull_request.merged_by?.login ?? null,
    };

    return merged;
  }
}
