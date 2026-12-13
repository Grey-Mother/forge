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
export interface GraphqlResponse {
  errors?: { message: string }[];
}

// NOTE: the body of a GitHub error response
export interface GitHubError {
  message?: string;
}
