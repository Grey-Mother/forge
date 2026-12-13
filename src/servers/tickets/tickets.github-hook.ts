import { HeldPullRequest, Transition, MergedPullRequest, OpenGate } from './tickets.types';
import { PipelineInput, PipelineState, PipelineTicket, Applied } from './tickets.types';
import { apply, closeGate, isDone, logFields, toState } from './tickets.pipeline';
import { PullRequestRow } from '../../integrations/postgres/postgres.types';
import { RequestContext } from '../../middlewares/context';
import { isMerged } from './tickets.pull-requests';
import { transition } from './tickets.transition';
import { GitHub } from '../../helpers/constants';
import { TicketsMerges } from './tickets.merges';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { isEmpty } from '../../helpers/utils';

export class TicketsGitHubHook {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly merges: TicketsMerges,
  ) {}

  /**
   * Applies a pull request merged on GitHub in one transaction with its delivery, so a redelivery
   * changes nothing and a failure saves neither. The ticket is locked before its pull requests are
   * counted, so two deliveries at once for a two-repo run cannot each miss the other's merge.
   */
  async mergedOnGitHub(context: RequestContext, merged: MergedPullRequest): Promise<void> {
    const applied: Applied | undefined = await this.ticketsModel.transaction(async (model) => {
      const isNew: boolean = await model.saveDelivery(GitHub.PROVIDER, merged.delivery_id);

      if (!isNew) {
        logger.info({ context }, 'Ignored a GitHub delivery already applied');

        return undefined;
      }

      const merging: Applied | undefined = await this.recordPullRequest(model, context, merged);

      return merging;
    });

    if (applied) await this.merges.afterCommit(context, applied);
  }

  // NOTE: only a pull request of the latest succeeded build run of a ticket still open counts
  private async recordPullRequest(
    model: TicketsModel,
    context: RequestContext,
    merged: MergedPullRequest,
  ): Promise<Applied | undefined> {
    const log: Record<string, unknown> = { context, repo: merged.repo, number: merged.number };
    const held: HeldPullRequest | undefined = await this.lockPullRequestTicket(model, merged);

    if (!held) {
      logger.info(log, 'Ignored a merged pull request of no open ticket');

      return undefined;
    }

    const { ticket, pull } = held;
    const pulls: PullRequestRow[] = await model.listPullRequests(ticket.id);

    if (!this.isOfRun(pull, pulls)) {
      logger.info(
        { ...log, ticket_id: ticket.id },
        'Ignored a merged pull request of an older run',
      );

      return undefined;
    }

    const applied: Applied | undefined = await this.finishWhenAllMerged(
      model,
      context,
      held,
      pulls,
      merged,
    );

    return applied;
  }

  private isOfRun(pull: PullRequestRow, pulls: PullRequestRow[]): boolean {
    const ofRun: boolean = pulls.some(({ id }) => id === pull.id);

    return ofRun;
  }

  // NOTE: records the merge; the ticket waits until every pull request of its run is merged
  private async finishWhenAllMerged(
    model: TicketsModel,
    context: RequestContext,
    { ticket, pull }: HeldPullRequest,
    pulls: PullRequestRow[],
    merged: MergedPullRequest,
  ): Promise<Applied | undefined> {
    await model.setMerged(pull.id);

    const unmerged: PullRequestRow[] = pulls.filter((p) => p.id !== pull.id && !isMerged(p));

    if (!isEmpty(unmerged)) {
      logger.info(
        { ...logFields(context, ticket), unmerged: unmerged.length, of: pulls.length },
        'Merged a pull request; the run has more to merge',
      );

      return undefined;
    }

    const applied: Applied | undefined = await this.finishMerged(model, context, ticket, merged);

    return applied;
  }

  // NOTE: the pull request and its ticket, locked, unless the ticket is done or cancelled
  private async lockPullRequestTicket(
    model: TicketsModel,
    merged: MergedPullRequest,
  ): Promise<HeldPullRequest | undefined> {
    const pull: PullRequestRow | undefined = await model.getPullRequest(merged.repo, merged.number);

    if (!pull) return undefined;

    const ticket: PipelineTicket | undefined = await model.getByIdForUpdate(pull.ticket_id, false);

    // NOTE: read again under the lock: a run of another ticket may have taken it meanwhile
    const moved: boolean = await this.hasMoved(model, pull);

    if (moved) {
      const relocked: HeldPullRequest | undefined = await this.lockPullRequestTicket(model, merged);

      return relocked;
    }

    if (!ticket || isDone(ticket) || this.isCancelled(ticket)) return undefined;

    const held: HeldPullRequest = { ticket, pull };

    return held;
  }

  private async hasMoved(model: TicketsModel, pull: PullRequestRow): Promise<boolean> {
    const current: PullRequestRow | undefined = await model.getPullRequest(pull.repo, pull.number);
    const moved: boolean = current?.ticket_id !== pull.ticket_id;

    return moved;
  }

  /**
   * Feeds merged once every pull request is merged, closing an open code_review gate as approved by
   * the person who merged. A state that cannot take it is logged, not refused: GitHub would show
   * the delivery as failed.
   */
  private async finishMerged(
    model: TicketsModel,
    context: RequestContext,
    ticket: PipelineTicket,
    { merged_by }: MergedPullRequest,
  ): Promise<Applied | undefined> {
    const input: PipelineInput = { type: 'merged' };
    const state: PipelineState = toState(ticket);
    const fits: Transition | undefined = transition(state, input);

    if (!fits) {
      logger.warn(
        { ...logFields(context, ticket), status: ticket.status, station: ticket.station },
        'Refused a pull request merged on GitHub that the ticket cannot take',
      );

      return undefined;
    }

    const decidedBy: string = this.toDecidedBy(merged_by);

    if (this.isCodeReview(ticket.gate))
      await closeGate(model, ticket.gate.id, { status: 'approved' }, decidedBy);

    const applied: Applied = await apply(model, context, ticket, input);

    return applied;
  }

  private isCodeReview(gate: OpenGate | null): gate is OpenGate {
    const codeReview: boolean = gate?.kind === 'code_review';

    return codeReview;
  }

  // NOTE: github:<login>, or github alone when GitHub names no one
  private toDecidedBy(login: string | null): string {
    const decidedBy: string = login ? `${GitHub.DECIDED_BY_PREFIX}${login}` : GitHub.PROVIDER;

    return decidedBy;
  }

  private isCancelled(ticket: PipelineTicket): boolean {
    const cancelled: boolean = ticket.status === 'cancelled';

    return cancelled;
  }
}
