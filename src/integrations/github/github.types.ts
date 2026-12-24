// NOTE: the fields forge reads from GitHub's pull request object
export interface GitHubPullRequest {
  number: number;
  node_id: string;
  title: string;
  draft: boolean;
  merged: boolean;
  state: 'open' | 'closed';
  user: { login: string } | null;
  // NOTE: head.repo is null once the repo the pull request came from is deleted
  head: { repo: { full_name: string } | null };
  base: { repo: { full_name: string } };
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

// NOTE: the body of a GitHub error response
export interface GitHubError {
  message?: string;
}
