import { toGitHubError, GitHubClient } from '../../integrations/github/github.client';
import { PullRequestRow } from '../../integrations/postgres/postgres.types';
import { GitHubPullRequest } from '../../integrations/github/github.types';
import { GitHub, MergeRefusals } from '../../helpers/constants';
import { TicketsModel } from './tickets.model';
import { logger } from '../../helpers/logger';
import { isEmpty } from '../../helpers/utils';

// NOTE: the pull requests of a ticket's latest succeeded build run on GitHub; only after a commit
export class TicketsPullRequests {
  constructor(
    private readonly ticketsModel: TicketsModel,
    private readonly github: GitHubClient,
  ) {}

  // NOTE: squash-merges each one not merged yet; one that fails keeps GitHub's error as merge_error
  async merge(log: object, ticketId: string): Promise<boolean> {
    const pulls: PullRequestRow[] = await this.ticketsModel.listPullRequests(ticketId);

    // NOTE: another ticket's run reported them all since: nothing is merged, so a person decides
    if (isEmpty(pulls)) {
      logger.error(log, 'The ticket has no pull requests left to merge');

      return false;
    }

    const unmerged: PullRequestRow[] = this.toUnmerged(pulls);
    const merged: boolean[] = [];

    // NOTE: sequential, so a slow GitHub sees one call of forge's at a time
    for (const pull of unmerged) {
      const mergedOne: boolean = await this.mergeOne(log, pull);

      merged.push(mergedOne);
    }

    const allMerged: boolean = merged.every(Boolean);

    return allMerged;
  }

  // NOTE: best effort: a pull request that fails to close is logged and left open
  async close(log: object, ticketId: string): Promise<void> {
    const unmerged: PullRequestRow[] = await this.listUnmerged(ticketId);

    for (const pull of unmerged) {
      await this.closeOne(log, pull);
    }
  }

  private async listUnmerged(ticketId: string): Promise<PullRequestRow[]> {
    const pulls: PullRequestRow[] = await this.ticketsModel.listPullRequests(ticketId);
    const unmerged: PullRequestRow[] = this.toUnmerged(pulls);

    return unmerged;
  }

  private toUnmerged(pulls: PullRequestRow[]): PullRequestRow[] {
    const unmerged: PullRequestRow[] = pulls.filter((pull) => !isMerged(pull));

    return unmerged;
  }

  private async mergeOne(log: object, pull: PullRequestRow): Promise<boolean> {
    try {
      await this.squashMerge(pull);
    } catch (err) {
      const merged: boolean = await this.recordFailure(log, pull, err);

      return merged;
    }

    await this.ticketsModel.setMerged(pull.id);

    return true;
  }

  // NOTE: read first: one already merged on GitHub is only recorded, and REST cannot merge a draft
  private async squashMerge({ repo, number }: PullRequestRow): Promise<void> {
    const remote: GitHubPullRequest = await this.github.getPullRequest(repo, number);

    if (remote.merged) return;

    await this.checkMergeable(remote);

    if (remote.draft) await this.github.markReadyForReview(remote.node_id);

    await this.github.squashMerge(repo, number, remote.title);
  }

  // NOTE: an agent may report any number in the ticket's repositories; forge merges only its own
  private async checkMergeable(remote: GitHubPullRequest): Promise<void> {
    const botLogin: string = await this.github.getBotLogin();
    const refusal: string | undefined = findRefusal(remote, botLogin);

    if (refusal) throw new Error(refusal);
  }

  // NOTE: another replica or a person may have merged it first, so it counts as merged if it is now
  private async recordFailure(log: object, pull: PullRequestRow, err: unknown): Promise<boolean> {
    const { id, repo, number }: PullRequestRow = pull;
    const merged: boolean = await this.isMergedOnGitHub(log, pull);

    if (merged) {
      await this.ticketsModel.setMerged(id);

      return merged;
    }

    const error: string = toGitHubError(err);

    logger.warn({ ...log, repo, number, error }, 'Failed to merge a pull request');
    await this.ticketsModel.setMergeError(id, error);

    return merged;
  }

  // NOTE: a read that fails counts as not merged
  private async isMergedOnGitHub(log: object, { repo, number }: PullRequestRow): Promise<boolean> {
    try {
      const { merged }: GitHubPullRequest = await this.github.getPullRequest(repo, number);

      return merged;
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ ...log, repo, number, error }, 'Failed to read whether a pull request merged');

      return false;
    }
  }

  private async closeOne(log: object, { repo, number }: PullRequestRow): Promise<void> {
    try {
      await this.github.closePullRequest(repo, number);
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ ...log, repo, number, error }, 'Failed to close a pull request');
    }
  }
}

// NOTE: why forge will not merge it, or undefined: it must be open, from its own repo, by the App
function findRefusal(remote: GitHubPullRequest, botLogin: string): string | undefined {
  if (!isOpen(remote)) return MergeRefusals.CLOSED;

  if (!isFromBaseRepo(remote)) return MergeRefusals.FORK;

  if (!isOpenedBy(remote, botLogin)) return MergeRefusals.NOT_THE_APP;

  return undefined;
}

function isOpen({ state }: GitHubPullRequest): boolean {
  const open: boolean = state === GitHub.STATE.OPEN;

  return open;
}

// NOTE: a head repo that was deleted is null, so it counts as a fork
function isFromBaseRepo({ head, base }: GitHubPullRequest): boolean {
  const headRepo: string | undefined = head.repo?.full_name.toLowerCase();
  const baseRepo: string = base.repo.full_name.toLowerCase();
  const same: boolean = headRepo === baseRepo;

  return same;
}

function isOpenedBy({ user }: GitHubPullRequest, botLogin: string): boolean {
  const author: string | undefined = user?.login.toLowerCase();
  const opened: boolean = author === botLogin.toLowerCase();

  return opened;
}

export function isMerged(pull: PullRequestRow): boolean {
  const merged: boolean = pull.merged !== null;

  return merged;
}
