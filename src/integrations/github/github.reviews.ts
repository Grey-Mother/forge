import { PullRequestReview, GitHubReview } from './github.types';
import { GitHub } from '../../helpers/constants';

// NOTE: only what a person decided: a review of an App, a dismissed one or a mere comment decides nothing
export function toReviews(reviews: GitHubReview[], sha: string): PullRequestReview[] {
  const decided: PullRequestReview[] = reviews.flatMap((review) => toReview(review, sha));

  return decided;
}

function toReview(review: GitHubReview, sha: string): PullRequestReview[] {
  const { state, author, submittedAt, commit }: GitHubReview = review;

  if (!isDecided(state) || author?.__typename !== GitHub.PERSON || !submittedAt) return [];

  const decided: PullRequestReview = {
    state,
    login: author.login,
    submitted: Date.parse(submittedAt),
    current: commit?.oid === sha,
    comment: toComment(review),
  };

  return [decided];
}

function isDecided(state: string): state is PullRequestReview['state'] {
  const decided: boolean = state === GitHub.APPROVED || state === GitHub.CHANGES_REQUESTED;

  return decided;
}

// NOTE: the review's text, then each of its comments on a file as `path:line: text`
function toComment({ body, comments }: GitHubReview): string {
  const inline: string[] = comments.nodes.map(({ path, line, body: text }) => {
    const place: string = line === null ? path : `${path}:${line}`;

    return `${place}: ${text.trim()}`;
  });

  const comment: string = [body.trim(), ...inline].filter(Boolean).join(GitHub.NEWLINE);

  return comment;
}
