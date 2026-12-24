import { GitHubPullRequest, GraphqlResponse, Installation, AccessToken } from './github.types';
import { GitHubAppSettings, InstallationToken, GitHubApp } from './github.types';
import axios, { AxiosInstance, AxiosResponse, isAxiosError } from 'axios';
import { Headers, Common, GitHub } from '../../helpers/constants';
import { createPrivateKey, createSign, KeyObject } from 'crypto';
import HttpStatusCodes from 'http-status-codes';
import { GitHubError } from './github.types';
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

  // NOTE: GraphQL only: REST cannot take a pull request out of draft
  async markReadyForReview(nodeId: string): Promise<void> {
    const headers: Record<string, string> = await this.authorize();
    const body: Record<string, unknown> = {
      query: GitHub.MARK_READY_FOR_REVIEW,
      variables: { id: nodeId },
    };

    const { data }: AxiosResponse<GraphqlResponse> = await this.http.post<GraphqlResponse>(
      this.graphqlUrl,
      body,
      { headers },
    );

    if (!data.errors?.length) return;

    const messages: string = data.errors
      .map(({ message }) => message)
      .join(GitHub.GRAPHQL_ERROR_SEPARATOR);

    throw new Error(messages);
  }

  async squashMerge(repo: string, number: number, title: string): Promise<void> {
    const headers: Record<string, string> = await this.authorize();
    const body: Record<string, string> = { merge_method: GitHub.MERGE_METHOD, commit_title: title };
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
