import { AccessToken, GitHubPullRequest, GraphqlResponse, Installation } from './github.types';
import { createPrivateKey, createSign, KeyObject } from 'crypto';
import axios, { AxiosInstance, isAxiosError } from 'axios';
import { GitHub, Headers } from '../../helpers/constants';
import { InstallationToken } from './github.types';
import HttpStatusCodes from 'http-status-codes';
import { GitHubError } from './github.types';
import { env } from '../../helpers/env';

/**
 * Calls GitHub as the customer's GitHub App installation: signs the App JWT, finds the installation
 * of GITHUB_ORG and caches its token until shortly before it expires. REST and GraphQL go to
 * GITHUB_API_URL, so GitHub Enterprise works too.
 */
export class GitHubClient {
  private readonly http: AxiosInstance;
  private readonly key: KeyObject;
  private readonly graphqlUrl: string;
  private token?: InstallationToken;

  constructor() {
    this.http = axios.create({
      baseURL: env.GITHUB_API_URL,
      timeout: env.HTTP_TIMEOUT,
      headers: {
        [Headers.ACCEPT]: GitHub.ACCEPT,
        [Headers.GITHUB_API_VERSION]: GitHub.API_VERSION,
      },
    });
    // NOTE: an env file holds one line per value, so a key written there carries \n for its newlines
    this.key = createPrivateKey(env.GITHUB_APP_PRIVATE_KEY.replaceAll('\\n', '\n'));
    this.graphqlUrl = toGraphqlUrl(env.GITHUB_API_URL);
  }

  async getPullRequest(repo: string, number: number): Promise<GitHubPullRequest> {
    const headers: Record<string, string> = await this.authorize();

    const { data } = await this.http.get<GitHubPullRequest>(`/repos/${repo}/pulls/${number}`, {
      headers,
    });

    return data;
  }

  // NOTE: GraphQL only: REST cannot take a pull request out of draft
  async markReadyForReview(nodeId: string): Promise<void> {
    const headers: Record<string, string> = await this.authorize();
    const body: Record<string, unknown> = {
      query: GitHub.MARK_READY_FOR_REVIEW,
      variables: { id: nodeId },
    };

    const { data } = await this.http.post<GraphqlResponse>(this.graphqlUrl, body, { headers });

    if (data.errors?.length) throw new Error(data.errors.map(({ message }) => message).join('; '));
  }

  async squashMerge(repo: string, number: number, title: string): Promise<void> {
    const headers: Record<string, string> = await this.authorize();
    const body: Record<string, string> = { merge_method: GitHub.MERGE_METHOD, commit_title: title };

    await this.http.put(`/repos/${repo}/pulls/${number}/merge`, body, { headers });
  }

  async closePullRequest(repo: string, number: number): Promise<void> {
    const headers: Record<string, string> = await this.authorize();
    const body: Record<string, string> = { state: GitHub.STATE.CLOSED };

    await this.http.patch(`/repos/${repo}/pulls/${number}`, body, { headers });
  }

  // NOTE: as the installation, with its cached token or a new one once that is due for refresh
  private async authorize(): Promise<Record<string, string>> {
    const cached: InstallationToken | undefined = this.token;
    const { token }: InstallationToken = isFresh(cached) ? cached : await this.newToken();
    const headers: Record<string, string> = bearer(token);

    return headers;
  }

  private async newToken(): Promise<InstallationToken> {
    const headers: Record<string, string> = bearer(this.signJwt());
    const installation: number = await this.getInstallationId(headers);

    const { data } = await this.http.post<AccessToken>(
      `/app/installations/${installation}/access_tokens`,
      undefined,
      { headers },
    );

    const refresh: number = Date.parse(data.expires_at) - GitHub.TOKEN_REFRESH_MARGIN_MS;
    const token: InstallationToken = { token: data.token, refresh };

    this.token = token;

    return token;
  }

  // NOTE: GITHUB_ORG is an organization, or a personal account when the org lookup is 404
  private async getInstallationId(headers: Record<string, string>): Promise<number> {
    try {
      const { data: org } = await this.http.get<Installation>(
        `/orgs/${env.GITHUB_ORG}/installation`,
        { headers },
      );

      return org.id;
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }

    const { data: user } = await this.http.get<Installation>(
      `/users/${env.GITHUB_ORG}/installation`,
      { headers },
    );

    return user.id;
  }

  private signJwt(): string {
    const now: number = Math.floor(Date.now() / 1000);
    const header: string = toBase64Url(GitHub.JWT_HEADER);
    const payload: string = toBase64Url({
      iat: now - GitHub.JWT_BACKDATE_S,
      exp: now + GitHub.JWT_TTL_S,
      iss: env.GITHUB_APP_ID,
    });
    const signed: string = `${header}.${payload}`;
    const signature: string = createSign(GitHub.JWT_SIGN_ALGORITHM)
      .update(signed)
      .sign(this.key, 'base64url');
    const jwt: string = `${signed}.${signature}`;

    return jwt;
  }
}

/**
 * GitHub's own message for a failed call, e.g. "Pull Request is not mergeable", else the error's.
 * Log this, never the error itself: its request carries the installation token.
 */
export function toGitHubError(err: unknown): string {
  const answered: string | undefined = isAxiosError<GitHubError>(err)
    ? err.response?.data?.message
    : undefined;
  const thrown: string = err instanceof Error ? err.message : String(err);
  const message: string = answered ?? thrown;

  return message;
}

/** GitHub's GraphQL URL for a REST API URL: /graphql beside it, or /api/graphql on Enterprise. */
export function toGraphqlUrl(apiUrl: string): string {
  const base: string = apiUrl.replace(/\/+$/, '');
  const url: string = isEnterprise(base)
    ? `${base.slice(0, -GitHub.ENTERPRISE_REST_PATH.length)}${GitHub.ENTERPRISE_GRAPHQL_PATH}`
    : `${base}${GitHub.GRAPHQL_PATH}`;

  return url;
}

function isEnterprise(apiUrl: string): boolean {
  return apiUrl.endsWith(GitHub.ENTERPRISE_REST_PATH);
}

function isFresh(token?: InstallationToken): token is InstallationToken {
  const fresh: boolean = token !== undefined && Date.now() < token.refresh;

  return fresh;
}

function isNotFound(err: unknown): boolean {
  const notFound: boolean = isAxiosError(err) && err.response?.status === HttpStatusCodes.NOT_FOUND;

  return notFound;
}

function bearer(token: string): Record<string, string> {
  const headers: Record<string, string> = {
    [Headers.AUTHORIZATION]: `${GitHub.AUTH_SCHEME} ${token}`,
  };

  return headers;
}

function toBase64Url(value: Record<string, unknown>): string {
  const encoded: string = Buffer.from(JSON.stringify(value)).toString('base64url');

  return encoded;
}
