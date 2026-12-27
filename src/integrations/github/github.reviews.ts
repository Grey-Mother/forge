import { PullRequestReview, GitHubReview } from './github.types';
import { GitHub } from '../../helpers/constants';

// NOTE: only what a person decided: a review of an App, a dismissed one or a mere comment decides nothing.
// clockAhead turns GitHub's time into forge's, which a gate has
export function toReviews(
  reviews: GitHubReview[],
  sha: string,
  clockAhead: number,
): PullRequestReview[] {
  const decided: PullRequestReview[] = reviews.flatMap((review) =>
    toReview(review, sha, clockAhead),
  );

  return decided;
}

function toReview(review: GitHubReview, sha: string, clockAhead: number): PullRequestReview[] {
  const { state, author, submittedAt, commit }: GitHubReview = review;

  if (!isDecided(state) || !isPerson(author) || !submittedAt) return [];

  const decided: PullRequestReview = {
    state,
    login: author.login,
    submitted: Date.parse(submittedAt) + clockAhead,
    current: commit?.oid === sha,
    comment: toComment(review),
  };

  return [decided];
}

function isDecided(state: string): state is PullRequestReview['state'] {
  const decided: boolean = state === GitHub.APPROVED || state === GitHub.CHANGES_REQUESTED;

  return decided;
}

function isPerson(author: GitHubReview['author']): author is NonNullable<GitHubReview['author']> {
  const person: boolean = author?.__typename === GitHub.PERSON;

  return person;
}

// NOTE: the review's text, then each of its comments on a file as `path:line: text`, then how many were not read
function toComment({ body, comments: { totalCount, nodes } }: GitHubReview): string {
  const inline: string[] = nodes.map(({ path, line, body: text }) => {
    const place: string = line ? `${path}:${line}` : path;
    const item: string = `${place}: ${text.trim()}`;

    return item;
  });

  const left: number = totalCount - nodes.length;
  const more: string[] = left > 0 ? [`${left}${GitHub.MORE_COMMENTS}`] : [];
  const comment: string = [body.trim(), ...inline, ...more].filter(Boolean).join(GitHub.NEWLINE);

  return comment;
}
