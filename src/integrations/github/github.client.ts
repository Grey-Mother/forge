import { GitHubPullRequest, GraphqlResponse, Installation, AccessToken } from './github.types';
import { GitHubCheckedCommit, GitHubCheckContext, GitHubCheckedPull } from './github.types';
import { GitHubAppSettings, InstallationToken, GitHubApp } from './github.types';
import axios, { AxiosInstance, AxiosResponse, isAxiosError } from 'axios';
import { PullRequestReviews, PullRequestReview } from './github.types';
import { Headers, Common, GitHub } from '../../helpers/constants';
import { GitHubReviewedPull, ReviewsData } from './github.types';
import { createPrivateKey, createSign, KeyObject } from 'crypto';
import { PullRequestChecks, ChecksData } from './github.types';
import HttpStatusCodes from 'http-status-codes';
import { GitHubRelease } from './github.types';
import { GitHubError } from './github.types';
import { toReviews } from './github.reviews';
import { toChecks } from './github.checks';
import { env } from '../../helpers/env';

// NOTE: calls GitHub as one organization's App installation, token cached; REST and GraphQL
export class GitHubClient {
  private readonly http: AxiosInstance;
  private readonly key: KeyObject;
  private readonly graphqlUrl: string;
  private readonly organization: string;
  private readonly appId: string;
  private token?: InstallationToken;
  private botLogin?: string;
  // NOTE: how far forge's clock is ahead of GitHub's (ms), as of the last GraphQL answer
  private clockAhead: number = 0;

  constructor({ name, appId, privateKey }: GitHubAppSettings) {
    this.http = axios.create({
      baseURL: env.GITHUB_API_URL,
      timeout: env.HTTP_TIMEOUT,
      headers: {
        [Headers.ACCEPT]: GitHub.ACCEPT,
        [Headers.GITHUB_API_VERSION]: GitHub.API_VERSION,
      },
    });

    // NOTE: a token GitHub refuses (the App was reinstalled, the token revoked) is not used again
    this.http.interceptors.response.use(undefined, (err: unknown) => this.forgetRefused(err));

    const pem: string = toPem(privateKey);

    // NOTE: throws on a key that is not one, so a bad Secret stops forge at its start
    this.key = createPrivateKey(pem);
    this.graphqlUrl = toGraphqlUrl(env.GITHUB_API_URL);
    this.organization = name;
    this.appId = appId;
  }

  async getPullRequest(repo: string, number: number): Promise<GitHubPullRequest> {
    const headers: Record<string, string> = await this.authorize();
    const path: string = `${toRepoPath(repo)}${GitHub.PULLS_PATH}${number}`;

    const { data }: AxiosResponse<GitHubPullRequest> = await this.http.get<GitHubPullRequest>(
      path,
      {
        headers,
      },
    );

    return data;
  }

  // NOTE: the newest page of them, drafts included
  async listReleases(repo: string): Promise<GitHubRelease[]> {
    const headers: Record<string, string> = await this.authorize();
    const path: string = `${toRepoPath(repo)}${GitHub.RELEASES_PATH}`;

    const { data }: AxiosResponse<GitHubRelease[]> = await this.http.get<GitHubRelease[]>(path, {
      headers,
      params: { per_page: GitHub.PAGE_SIZE },
    });

    return data;
  }

  // NOTE: the text of a file at a branch, tag or commit
  async getFile(repo: string, filePath: string, ref: string): Promise<string> {
    const authorization: Record<string, string> = await this.authorize();
    const path: string = `${toRepoPath(repo)}${GitHub.CONTENTS_PATH}${filePath}`;

    const { data }: AxiosResponse<string> = await this.http.get<string>(path, {
      headers: { ...authorization, [Headers.ACCEPT]: GitHub.ACCEPT_RAW },
      params: { ref },
      responseType: 'text',
    });

    return data;
  }

  // NOTE: GraphQL only: REST cannot take a pull request out of draft
  async markReadyForReview(nodeId: string): Promise<void> {
    await this.graphql(GitHub.MARK_READY_FOR_REVIEW, { id: nodeId });
  }

  // NOTE: every page of the last commit's checks; sha is the first page's, so a merge with it fails once a commit is pushed
  async getChecks(repo: string, number: number): Promise<PullRequestChecks> {
    const pull: GitHubCheckedPull = await this.getCheckedPull(repo, number);
    const { state, isDraft: draft, commit: first }: GitHubCheckedPull = pull;
    const pages: GitHubCheckedCommit[] = [first];
    let after: string | undefined = nextCursorOf(first);

    while (after) {
      const { commit }: GitHubCheckedPull = await this.getCheckedPull(repo, number, after);

      pages.push(commit);
      after = nextCursorOf(commit);
    }

    const contexts: GitHubCheckContext[] = pages.flatMap(
      ({ statusCheckRollup }) => statusCheckRollup?.contexts.nodes ?? [],
    );

    // NOTE: every page has the same suites
    const { totalCount, nodes: suites }: GitHubCheckedCommit['checkSuites'] = first.checkSuites;

    if (totalCount > suites.length) throw new Error(GitHub.TOO_MANY_SUITES);

    const checks: PullRequestChecks = {
      sha: first.oid,
      state,
      draft,
      ...toChecks(contexts, suites),
    };

    return checks;
  }

  // NOTE: what people who can push to the repository decided about the pull request, each one's latest review
  async getReviews(repo: string, number: number): Promise<PullRequestReviews> {
    const [owner, name]: string[] = repo.split(GitHub.REPO_SEPARATOR);
    const { repository }: ReviewsData = await this.graphql<ReviewsData>(GitHub.REVIEWS_QUERY, {
      owner,
      name,
      number,
    });

    const pull: GitHubReviewedPull | null | undefined = repository?.pullRequest;

    if (!pull) throw new Error(GitHub.NO_DATA);

    const { state, headRefOid: sha, baseRefName: base, mergeable }: GitHubReviewedPull = pull;
    const decided: PullRequestReview[] = toReviews(pull, this.clockAhead);
    const reviews: PullRequestReviews = { sha, state, base, mergeable, reviews: decided };

    return reviews;
  }

  // NOTE: the pull request's last commit with one page of its checks
  private async getCheckedPull(
    repo: string,
    number: number,
    after?: string,
  ): Promise<GitHubCheckedPull> {
    const [owner, name]: string[] = repo.split(GitHub.REPO_SEPARATOR);
    const variables: Record<string, unknown> = { owner, name, number, after };
    const { repository }: ChecksData = await this.graphql<ChecksData>(
      GitHub.CHECKS_QUERY,
      variables,
    );

    const pull = repository?.pullRequest;
    const commit: GitHubCheckedCommit | undefined = pull?.commits.nodes[0]?.commit;

    if (!pull || !commit) throw new Error(GitHub.NO_COMMIT);

    const checked: GitHubCheckedPull = { state: pull.state, isDraft: pull.isDraft, commit };

    return checked;
  }

  // NOTE: an answer with errors throws even when it has data: half of the checks must not pass for all of them
  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const headers: Record<string, string> = await this.authorize();
    const { data: answer, headers: answered }: AxiosResponse<GraphqlResponse<T>> =
      await this.http.post<GraphqlResponse<T>>(this.graphqlUrl, { query, variables }, { headers });

    this.clockAhead = toClockAhead(answered.date);

    const { data, errors = [] }: GraphqlResponse<T> = answer;

    if (!data || errors.length) {
      const messages: string = errors
        .map(({ message }) => message)
        .join(GitHub.GRAPHQL_ERROR_SEPARATOR);

      throw new Error(messages || GitHub.NO_DATA);
    }

    return data;
  }

  // NOTE: GitHub refuses the merge when `sha` is no longer the head, so nothing unchecked is merged
  async squashMerge(repo: string, number: number, title: string, sha: string): Promise<void> {
    const headers: Record<string, string> = await this.authorize();
    const body: Record<string, string> = {
      merge_method: GitHub.MERGE_METHOD,
      commit_title: title,
      sha,
    };

    const path: string = `${toRepoPath(repo)}${GitHub.PULLS_PATH}${number}${GitHub.MERGE_PATH}`;

    await this.http.put(path, body, { headers });
  }

  async closePullRequest(repo: string, number: number): Promise<void> {
    const headers: Record<string, string> = await this.authorize();
    const body: Record<string, string> = { state: GitHub.STATE.CLOSED };
    const path: string = `${toRepoPath(repo)}${GitHub.PULLS_PATH}${number}`;

    await this.http.patch(path, body, { headers });
  }

  // NOTE: the App's bot login, from GET /app with the App JWT; read once, as a slug never changes
  async getBotLogin(): Promise<string> {
    if (this.botLogin) return this.botLogin;

    const headers: Record<string, string> = bearer(this.signJwt());
    const { data }: AxiosResponse<GitHubApp> = await this.http.get<GitHubApp>(GitHub.APP_PATH, {
      headers,
    });

    const login: string = `${data.slug}${GitHub.BOT_SUFFIX}`;

    this.botLogin = login;

    return login;
  }

  // NOTE: as the installation, with its cached token or a new one once that is due for refresh
  private async authorize(): Promise<Record<string, string>> {
    const cached: InstallationToken | undefined = this.token;
    const { token }: InstallationToken = isFresh(cached) ? cached : await this.newToken();
    const headers: Record<string, string> = bearer(token);

    return headers;
  }

  private forgetRefused(err: unknown): never {
    if (isUnauthorized(err)) this.token = undefined;

    throw err;
  }

  private async newToken(): Promise<InstallationToken> {
    const jwt: string = this.signJwt();
    const headers: Record<string, string> = bearer(jwt);
    const installation: number = await this.getInstallationId(headers);
    const path: string = `${GitHub.APP_PATH}${GitHub.INSTALLATIONS_PATH}${installation}${GitHub.ACCESS_TOKENS_PATH}`;

    const { data }: AxiosResponse<AccessToken> = await this.http.post<AccessToken>(
      path,
      undefined,
      { headers },
    );

    const refresh: number = Date.parse(data.expires_at) - GitHub.TOKEN_REFRESH_MARGIN_MS;
    const token: InstallationToken = { token: data.token, refresh };

    this.token = token;

    return token;
  }

  // NOTE: the owner is an organization, or a personal account when the org lookup is 404
  private async getInstallationId(headers: Record<string, string>): Promise<number> {
    const orgPath: string = `${GitHub.ORGS_PATH}${this.organization}${GitHub.INSTALLATION_PATH}`;
    const userPath: string = `${GitHub.USERS_PATH}${this.organization}${GitHub.INSTALLATION_PATH}`;

    try {
      const { data: org }: AxiosResponse<Installation> = await this.http.get<Installation>(
        orgPath,
        { headers },
      );

      return org.id;
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }

    const { data: user }: AxiosResponse<Installation> = await this.http.get<Installation>(
      userPath,
      { headers },
    );

    return user.id;
  }

  private signJwt(): string {
    const nowMs: number = Date.now();
    const nowS: number = nowMs / GitHub.MS_PER_S;
    const now: number = Math.floor(nowS);
    const header: string = toBase64Url(GitHub.JWT_HEADER);
    const payload: string = toBase64Url({
      iat: now - GitHub.JWT_BACKDATE_S,
      exp: now + GitHub.JWT_TTL_S,
      iss: this.appId,
    });

    const signed: string = `${header}.${payload}`;
    const signature: string = createSign(GitHub.JWT_SIGN_ALGORITHM)
      .update(signed)
      .sign(this.key, GitHub.JWT_ENCODING);

    const jwt: string = `${signed}.${signature}`;

    return jwt;
  }
}

// NOTE: GitHub's message for a failed call, else the error's; log this, never the error itself
export function toGitHubError(err: unknown): string {
  const answered: string | undefined = isAxiosError<GitHubError>(err)
    ? err.response?.data?.message
    : undefined;

  const thrown: string = err instanceof Error ? err.message : String(err);
  const message: string = answered ?? thrown;

  return message;
}

// NOTE: a PEM (with newlines or \n, as a k8s Secret holds it) or a base64 PEM (as .env holds it)
export function toPem(key: string): string {
  if (key.startsWith(GitHub.PEM_PREFIX)) {
    const pem: string = key.replaceAll(GitHub.ESCAPED_NEWLINE, GitHub.NEWLINE);

    return pem;
  }

  const decoded: string = Buffer.from(key, GitHub.KEY_ENCODING).toString();

  return decoded;
}

// NOTE: owner and name encoded, so a repo name can never change which API path is called
function toRepoPath(repo: string): string {
  const separator: number = repo.indexOf(GitHub.REPO_SEPARATOR);
  const rawOwner: string = repo.slice(0, separator);
  const nameStart: number = separator + 1;
  const rawName: string = repo.slice(nameStart);
  const owner: string = encodeURIComponent(rawOwner);
  const name: string = encodeURIComponent(rawName);
  const path: string = `${GitHub.REPOS_PATH}${owner}${GitHub.REPO_SEPARATOR}${name}`;

  return path;
}

// NOTE: GitHub's GraphQL URL for a REST API URL: /graphql beside it, or /api/graphql on Enterprise
export function toGraphqlUrl(apiUrl: string): string {
  const base: string = apiUrl.replace(GitHub.TRAILING_SLASHES, Common.EMPTY_STRING);
  const url: string = isEnterprise(base)
    ? `${base.slice(0, -GitHub.ENTERPRISE_REST_PATH.length)}${GitHub.ENTERPRISE_GRAPHQL_PATH}`
    : `${base}${GitHub.GRAPHQL_PATH}`;

  return url;
}

// NOTE: 0 without a date, which GitHub always sends
function toClockAhead(date?: string): number {
  const ahead: number = date ? Date.now() - Date.parse(date) : 0;

  return ahead;
}

function nextCursorOf({ statusCheckRollup }: GitHubCheckedCommit): string | undefined {
  const { hasNextPage = false, endCursor = null } = statusCheckRollup?.contexts.pageInfo ?? {};
  const cursor: string | undefined = hasNextPage && endCursor ? endCursor : undefined;

  return cursor;
}

function isEnterprise(apiUrl: string): boolean {
  const enterprise: boolean = apiUrl.endsWith(GitHub.ENTERPRISE_REST_PATH);

  return enterprise;
}

function isFresh(token?: InstallationToken): token is InstallationToken {
  const fresh: boolean = token !== undefined && Date.now() < token.refresh;

  return fresh;
}

function isNotFound(err: unknown): boolean {
  const notFound: boolean = isAxiosError(err) && err.response?.status === HttpStatusCodes.NOT_FOUND;

  return notFound;
}

function isUnauthorized(err: unknown): boolean {
  const unauthorized: boolean =
    isAxiosError(err) && err.response?.status === HttpStatusCodes.UNAUTHORIZED;

  return unauthorized;
}

function bearer(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    [Headers.AUTHORIZATION]: `${GitHub.AUTH_SCHEME} ${token}`,
  };

  return headers;
}

function toBase64Url(value: Record<string, unknown>): string {
  const json: string = JSON.stringify(value);
  const encoded: string = Buffer.from(json).toString(GitHub.JWT_ENCODING);

  return encoded;
}
