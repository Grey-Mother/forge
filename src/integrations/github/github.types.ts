// NOTE: the fields forge reads from GitHub's pull request object
export interface GitHubPullRequest {
  number: number;
  node_id: string;
  title: string;
  body: string | null;
  draft: boolean;
  merged: boolean;
  // NOTE: null while it is not merged, and when GitHub names no one
  merged_by: { login: string } | null;
  merged_at: string | null;
  state: 'open' | 'closed';
  user: { login: string } | null;
  // NOTE: head.repo is null once the repo the pull request came from is deleted
  head: { repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
}

// NOTE: published_at is null only for a draft
export interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  published_at: string | null;
  html_url: string;
}

// NOTE: the fields forge reads from GET /app
export interface GitHubApp {
  slug: string;
}

// NOTE: an installation token and when forge stops using it (ms), a little before GitHub expires it
export interface InstallationToken {
  token: string;
  refresh: number;
}

export interface Installation {
  id: number;
}

export interface AccessToken {
  token: string;
  expires_at: string;
}

// NOTE: GraphQL answers 200 with errors, so a failed mutation is found here, not in the status
export interface GraphqlResponse<T> {
  data?: T;
  errors?: { message: string }[];
}

export const CHECKS_STATUSES = ['pending', 'passed', 'failed', 'none'] as const;

export type ChecksStatus = (typeof CHECKS_STATUSES)[number];

export interface FailedCheck {
  name: string;
  url?: string;
}

export type PullState = 'OPEN' | 'CLOSED' | 'MERGED';

// NOTE: whether it conflicts with its base branch, and nothing else; UNKNOWN while GitHub still works it out
export type Mergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';

// NOTE: the checks of a pull request's last commit, `sha`; failed is empty unless the status is failed
export interface PullRequestChecks {
  sha: string;
  state: PullState;
  draft: boolean;
  status: ChecksStatus;
  failed: FailedCheck[];
}

// NOTE: one run of a workflow; databaseId only grows, and a job that runs again stays in its run
export interface GitHubWorkflowRun {
  databaseId: number;
  event: string;
  url: string;
  workflow: { databaseId: number; name: string };
}

// NOTE: a check of GitHub Actions or of another App
export interface GitHubCheckRun {
  __typename: 'CheckRun';
  databaseId: number;
  name: string;
  status: string;
  conclusion: string | null;
  detailsUrl: string | null;
  checkSuite: {
    app: { slug: string } | null;
    workflowRun: GitHubWorkflowRun | null;
  };
}

// NOTE: a commit status, the older kind of check
export interface GitHubStatusContext {
  __typename: 'StatusContext';
  context: string;
  state: string;
  targetUrl: string | null;
}

export type GitHubCheckContext = GitHubCheckRun | GitHubStatusContext;

export interface GitHubCheckSuite {
  status: string;
  conclusion: string | null;
  checkRuns: { totalCount: number };
  // NOTE: null for an App other than GitHub Actions
  workflowRun: GitHubWorkflowRun | null;
}

// NOTE: a page of a pull request's checks
export interface GitHubCheckedPull {
  state: PullState;
  isDraft: boolean;
  commit: GitHubCheckedCommit;
}

// NOTE: statusCheckRollup is null for a commit without checks
export interface GitHubCheckedCommit {
  oid: string;
  checkSuites: { totalCount: number; nodes: GitHubCheckSuite[] };
  statusCheckRollup: {
    contexts: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      nodes: GitHubCheckContext[];
    };
  } | null;
}

export interface ChecksData {
  repository: {
    pullRequest: {
      state: PullState;
      isDraft: boolean;
      commits: { nodes: { commit: GitHubCheckedCommit }[] };
    } | null;
  } | null;
}

// NOTE: a review as GitHub answers it; author is null for a deleted account, commit for one that is gone
export interface GitHubReview {
  state: string;
  submittedAt: string | null;
  body: string;
  author: { __typename: string; login: string } | null;
  commit: { oid: string } | null;
  // NOTE: line is null for a comment on a whole file, or on a line no longer in the diff
  comments: { totalCount: number; nodes: { path: string; line: number | null; body: string }[] };
}

export interface GitHubReviewedPull {
  state: PullState;
  headRefOid: string;
  baseRefName: string;
  mergeable: Mergeable;
  latestOpinionatedReviews: { nodes: GitHubReview[] } | null;
  // NOTE: every request for changes that was not dismissed, of anyone
  reviews: { nodes: GitHubReview[] } | null;
}

export interface ReviewsData {
  repository: { pullRequest: GitHubReviewedPull | null } | null;
}

// NOTE: a person's approval or request for changes; submitted in ms, by forge's clock
export interface PullRequestReview {
  state: 'APPROVED' | 'CHANGES_REQUESTED';
  login: string;
  submitted: number;
  // NOTE: of the pull request's last commit, `sha`, not of an older one
  current: boolean;
  comment: string;
}

export interface PullRequestReviews {
  sha: string;
  state: PullState;
  // NOTE: the name of the branch it merges into
  base: string;
  mergeable: Mergeable;
  reviews: PullRequestReview[];
}

// NOTE: the body of a GitHub error response
export interface GitHubError {
  message?: string;
}

// NOTE: a GitHub App as forge holds it for one organization; two organizations may share one App
export interface GitHubAppSettings {
  // NOTE: the organization's login as GitHub spells it; its lower case names it in forge
  name: string;
  appId: string;
  // NOTE: a PEM, as toPem reads it
  privateKey: string;
  // NOTE: left out when the App has none: no delivery of this organization is taken
  webhookSecret?: string;
}

// NOTE: an organization forge is connected to, as GET /v1/organizations answers it
export interface Organization {
  // NOTE: lower case: what a ticket's `organization` holds
  login: string;
  name: string;
  // NOTE: true for the one a ticket gets when it names none
  default: boolean;
}

// NOTE: a webhook secret and the organizations whose App signs with it
export interface WebhookSecret {
  secret: string;
  organizations: string[];
}
