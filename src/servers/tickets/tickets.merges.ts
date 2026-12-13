import { PipelineAction, PipelineInput, PipelineTicket, isEnded, Applied } from './tickets.types';
import { PullRequestRow } from '../../integrations/postgres/postgres.types';
import { isMerged, TicketsPullRequests } from './tickets.pull-requests';
import { STATION_AGENT_TYPES, LoggedTicket, LogFields } from './tickets.types';
import { isInProgress, isReview } from './tickets.transition';
import { RequestContext } from '../../middlewares/context';
import { apply, logFields } from './tickets.pipeline';
import { TicketsService } from './tickets.service';
import { Headers } from '../../helpers/constants';
import { toLoggable } from '../../helpers/errors';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { isEmpty } from '../../helpers/utils';
import { randomUUID } from 'crypto';

// NOTE: what a move calls out to after its commit; a merge feeds its result back, so both live here
export class TicketsMerges {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly ticketsService: TicketsService,
    private readonly pullRequests: TicketsPullRequests,
  ) {}

  // NOTE: what a move calls out to, once its transaction has committed
  async afterCommit(context: RequestContext, applied: Applied): Promise<void> {
    const { ticket, actions } = applied;

    await this.publish(context, applied);

    if (actions.some((action) => this.isMerge(action))) await this.merge(context, ticket);

    if (actions.some((action) => this.isClose(action)))
      await this.closePullRequests(context, ticket);
  }

  private isMerge(action: PipelineAction): boolean {
    const merge: boolean = action.type === 'merge';

    return merge;
  }

  private isClose(action: PipelineAction): boolean {
    const close: boolean = action.type === 'close_pull_requests';

    return close;
  }

  private async publish(context: RequestContext, { ticket, requested }: Applied): Promise<void> {
    for (const run of requested) {
      try {
        await this.ticketsService.publishStationRequested(context, {
          run_id: run.id,
          ticket_id: ticket.id,
          ticket_key: ticket.key,
          station: run.name,
          agent_type: STATION_AGENT_TYPES[run.name],
          attempt: run.attempt,
          repositories: ticket.repositories,
        });
      } catch {
        // NOTE: logged by publishStationRequested; the run stays requested until the sweep fails it
        // and the normal retry follows
      }
    }
  }

  /**
   * Merges the ticket's pull requests on GitHub, then feeds merged or merge_failed through the
   * pipeline under the ticket's lock. A merge that throws leaves the ticket merge-pending, for the
   * sweep to merge again.
   */
  private async merge(context: RequestContext, ticket: LoggedTicket): Promise<void> {
    const log: LogFields = logFields(context, ticket);

    try {
      await this.pullRequests.merge(log, ticket.id);

      const applied: Applied | undefined = await this.ticketsModel.transaction((model) =>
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

  /**
   * Only while the ticket still waits for this merge: the hook may have finished it first. Merged
   * is read from the pull request rows under the lock, not from what the merge call answered.
   */
  private async applyMerge(
    model: TicketsModel,
    context: RequestContext,
    ticketId: string,
  ): Promise<Applied | undefined> {
    const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, false);

    if (!ticket || !this.isMergePending(ticket)) {
      logger.info({ context, ticket_id: ticketId }, 'Dropped the merge of a ticket that moved on');

      return undefined;
    }

    const input: PipelineInput = await this.mergeResultOf(model, ticketId);
    const applied: Applied = await apply(model, context, ticket, input);

    return applied;
  }

  // NOTE: no pull requests is merge_failed: a person decides, nothing was merged
  private async mergeResultOf(model: TicketsModel, ticketId: string): Promise<PipelineInput> {
    const pulls: PullRequestRow[] = await model.listPullRequests(ticketId);
    const merged: boolean = !isEmpty(pulls) && pulls.every((pull) => isMerged(pull));
    const input: PipelineInput = merged ? { type: 'merged' } : { type: 'merge_failed' };

    return input;
  }

  // NOTE: in progress at review with no open run (also TicketsModel.listMergePending; change both)
  private isMergePending(ticket: PipelineTicket): boolean {
    const pending: boolean =
      isInProgress(ticket.status) && isReview(ticket.station) && !this.hasOpenRun(ticket);

    return pending;
  }

  private hasOpenRun(ticket: PipelineTicket): boolean {
    const open: boolean = ticket.stations.some(({ status }) => !isEnded(status));

    return open;
  }

  // NOTE: best effort: the ticket stays cancelled whatever GitHub answers
  private async closePullRequests(context: RequestContext, ticket: LoggedTicket): Promise<void> {
    const log: LogFields = logFields(context, ticket);

    try {
      await this.pullRequests.close(log, ticket.id);
    } catch (err) {
      logger.error({ ...log, err: toLoggable(err) }, 'Failed to close the pull requests');
    }
  }

  // NOTE: the backstop for a merge cut short between the commit and GitHub, e.g. by a crash
  async sweepMerges(cutoff: number, isClosing: () => boolean): Promise<void> {
    if (isClosing()) return;

    const pending: string[] = await this.ticketsModel.listMergePending(cutoff);

    // NOTE: sequential on purpose: each ticket takes its lock, and its merge calls GitHub
    for (const ticketId of pending) {
      if (isClosing()) return;

      const context: RequestContext = { [Headers.X_REQUEST_ID]: randomUUID(), ticket_id: ticketId };

      try {
        await this.mergeAgain(context, ticketId, cutoff);
      } catch (err) {
        logger.error(
          { err: toLoggable(err), context },
          'Failed to merge again a ticket left waiting for its merge',
        );
      }
    }
  }

  /**
   * Merges a ticket still merge-pending past the cutoff when read again under its lock. A ticket
   * another transaction holds is skipped (SKIP LOCKED); one it claims has its modified bumped, so
   * other replicas skip it too. Safe to repeat: merged pull requests are skipped.
   */
  private async mergeAgain(
    context: RequestContext,
    ticketId: string,
    cutoff: number,
  ): Promise<void> {
    const claimed: PipelineTicket | undefined = await this.ticketsModel.transaction(
      async (model) => {
        const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(ticketId, true);

        if (!ticket || !this.isMergePending(ticket) || !this.isModifiedBefore(ticket, cutoff))
          return undefined;

        await model.touch(ticketId);

        return ticket;
      },
    );

    if (!claimed) return;

    const log: LogFields = logFields(context, claimed);

    logger.warn(log, 'Merging again a ticket left waiting for its merge');

    await this.merge(context, claimed);
  }

  private isModifiedBefore(ticket: PipelineTicket, cutoff: number): boolean {
    const before: boolean = Date.parse(ticket.modified) < cutoff;

    return before;
  }
}
