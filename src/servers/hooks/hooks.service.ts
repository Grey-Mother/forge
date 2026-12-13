import { TicketsOrchestrator } from '../tickets/tickets.orchestrator';
import { mergedEventSchema, MergedEvent } from './hooks.types';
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
    const parsed: ZodSafeParseResult<MergedEvent> = mergedEventSchema.safeParse(ctx.request.body);

    if (!this.isPullRequestEvent(event) || !parsed.success) {
      logger.info({ context: ctx.context, event }, 'Ignored a GitHub event');

      return;
    }

    const merged: MergedPullRequest = this.toMerged(ctx, parsed.data);

    await this.orchestrator.mergedOnGitHub(ctx.context, merged);
  }

  private isPullRequestEvent(event: string): boolean {
    return event === GitHub.HOOK_EVENT;
  }

  private toMerged(ctx: Context, { pull_request, repository }: MergedEvent): MergedPullRequest {
    const merged: MergedPullRequest = {
      delivery_id: ctx.get(Headers.X_GITHUB_DELIVERY),
      repo: repository.full_name,
      number: pull_request.number,
      merged_by: pull_request.merged_by.login,
    };

    return merged;
  }
}
