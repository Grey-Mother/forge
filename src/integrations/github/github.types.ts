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
