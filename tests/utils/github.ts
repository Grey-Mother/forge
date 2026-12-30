import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { Common, GitHub, Headers } from '../../src/helpers/constants';
import {
  GitHubCheckContext,
  GitHubCheckedCommit,
  GitHubCheckSuite,
  GitHubCheckRun,
  GitHubWorkflowRun,
  GitHubReview,
  Mergeable,
  PullState,
  GitHubRelease,
} from '../../src/integrations/github/github.types';
import HttpStatusCodes from 'http-status-codes';
import { PullRequestRef } from './pipeline';
import { AddressInfo } from 'net';
import dotenv from 'dotenv';

// NOTE: override, since GitHub Actions sets GITHUB_API_URL to the real GitHub on every runner
dotenv.config({ path: `.env`, quiet: true, override: true });

// NOTE: a fake GitHub over HTTP recording every request; integration tests serve() it

const INSTALLATION_ID: number = 42;
const TOKEN_TTL_MS: number = 3_600_000;
const NOT_FOUND: Reply = { status: HttpStatusCodes.NOT_FOUND, body: { message: 'Not Found' } };
const BAD_CREDENTIALS: Reply = {
  status: HttpStatusCodes.UNAUTHORIZED,
  body: { message: 'Bad credentials' },
};

const MINTED_TOKEN: RegExp = /^Bearer token-(\d+)$/;
const APP_SLUG: string = 'forge-test';
// NOTE: the login of the App's bot, which opens every pull request the fake was not told about
export const BOT_LOGIN: string = `${APP_SLUG}[bot]`;

export interface FakePullRequest {
  title: string;
  // NOTE: null unless told, as for a pull request without a description
  body?: string;
  draft: boolean;
  merged: boolean;
  // NOTE: the login of who merged it
  mergedBy?: string;
  // NOTE: when it merged, just now unless told
  mergedAt?: string;
  state: 'open' | 'closed';
  author: string;
  // NOTE: the repo the head branch is in, the base repo unless told; null once it was deleted
  headRepo: string | null;
  // NOTE: the status and message the merge call answers instead of merging
  failMerge?: { status: number; message: string };
  // NOTE: the merge call fails, yet the pull request is merged (another replica or a person)
  mergedAnyway?: boolean;
  failClose?: boolean;
  failRead?: boolean;
  // NOTE: what its last commit's checks query answers, one passed check run unless told
  checks: FakeChecks;
  // NOTE: what replaces them once a draft is marked ready, for a repo that skips checks on drafts
  readyChecks?: FakeChecks;
  sha: string;
  // NOTE: the branch it merges into, main unless told
  base?: string;
  // NOTE: MERGEABLE unless told
  mergeable?: Mergeable;
  // NOTE: the latest review of each person, none unless told
  reviews?: GitHubReview[];
  // NOTE: requests for changes sent before each person's latest review
  earlier?: GitHubReview[];
}

export interface FakeChecks {
  contexts: GitHubCheckContext[];
  suites?: GitHubCheckSuite[];
  // NOTE: as many as listed unless told
  suiteCount?: number;
  // NOTE: how many contexts one page holds, all of them unless told
  pageSize?: number;
  // NOTE: answered beside the data, as GitHub does for what it could not read
  errors?: { message: string }[];
}

export function workflowRun(overrides: Partial<GitHubWorkflowRun> = {}): GitHubWorkflowRun {
  const run: GitHubWorkflowRun = {
    databaseId: 1,
    event: 'push',
    url: 'https://github.com/runs/1',
    workflow: { databaseId: 1, name: 'CI' },
    ...overrides,
  };

  return run;
}

// NOTE: a person's review sent now, of the commit every pull request of the fake has unless told
export function review(state: string, overrides: Partial<GitHubReview> = {}): GitHubReview {
  const sent: GitHubReview = {
    state,
    submittedAt: new Date().toISOString(),
    body: '',
    author: { __typename: 'User', login: 'octocat' },
    commit: { oid: 'a'.repeat(40) },
    comments: { totalCount: 0, nodes: [] },
    ...overrides,
  };

  return sent;
}

export function checkRun(
  name: string,
  conclusion: string | null = 'SUCCESS',
  overrides: Partial<GitHubCheckRun> = {},
): GitHubCheckRun {
  const run: GitHubCheckRun = {
    __typename: 'CheckRun',
    databaseId: 1,
    name,
    status: conclusion ? 'COMPLETED' : 'IN_PROGRESS',
    conclusion,
    detailsUrl: `https://github.com/checks/${name}`,
    checkSuite: {
      app: { slug: 'github-actions' },
      workflowRun: workflowRun(),
    },
    ...overrides,
  };

  return run;
}

// NOTE: a JSON body forge sends; only the fields the fake reads are named
export interface FakeBody {
  query?: string;
  state?: FakePullRequest['state'];
  variables?: { id?: string; owner?: string; name?: string; number?: number; after?: string };
  [field: string]: unknown;
}

export interface FakeRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  accept?: string;
  authorization?: string;
  body?: FakeBody;
}

type Reply = { status: number; body: unknown };

interface Route {
  method: string;
  pattern: RegExp;
  handle: (match: RegExpMatchArray, body?: FakeBody) => Reply;
}

export class GitHubFake {
  readonly requests: FakeRequest[] = [];
  private readonly pulls: Map<string, FakePullRequest> = new Map();
  private readonly nodes: Map<string, [string, number]> = new Map();
  // NOTE: what forge reads of releases: the list, and the text of a file by its ref
  releases: GitHubRelease[] = [];
  readonly files: Map<string, string> = new Map();
  // NOTE: GitHub Enterprise paths carry a prefix (/api/v3, /api/graphql), so routes match the end
  private readonly routes: Route[] = [
    {
      method: 'GET',
      pattern: /\/orgs\/[^/]+\/installation$/,
      handle: () => this.orgInstallation(),
    },
    { method: 'GET', pattern: /\/users\/[^/]+\/installation$/, handle: () => this.installation() },
    { method: 'GET', pattern: /\/app$/, handle: () => this.app() },
    {
      method: 'GET',
      pattern: /\/repos\/[^/]+\/[^/]+\/releases$/,
      handle: () => ({ status: HttpStatusCodes.OK, body: this.releases }),
    },
    {
      method: 'GET',
      pattern: /\/repos\/[^/]+\/[^/]+\/contents\/.+$/,
      handle: () => this.getFile(),
    },
    {
      method: 'POST',
      pattern: /\/app\/installations\/\d+\/access_tokens$/,
      handle: () => this.accessToken(),
    },
    {
      method: 'GET',
      pattern: /\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/,
      handle: (m) => this.getPull(m),
    },
    {
      method: 'PATCH',
      pattern: /\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/,
      handle: (m, body) => this.updatePull(m, body),
    },
    {
      method: 'PUT',
      pattern: /\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/,
      handle: (m) => this.mergePull(m),
    },
    { method: 'POST', pattern: /\/graphql$/, handle: (_m, body) => this.graphql(body) },
  ];

  private server?: Server;
  private tokens: number = 0;
  // NOTE: while set, merge calls are recorded but not answered
  private mergeHold?: Promise<void>;
  // NOTE: installation tokens up to this number are refused with 401, as GitHub does once revoked
  private revokedTokens: number = 0;
  // NOTE: false answers 404 for the org, as GitHub does for a personal account
  isOrg: boolean = true;
  tokenTtlMs: number = TOKEN_TTL_MS;
  // NOTE: how far its clock is behind (ms), as its Date header tells
  clockBehind: number = 0;

  // NOTE: answers the base URL it serves
  async start(port: number = 0): Promise<string> {
    const server: Server = createServer((req, res) => void this.handle(req, res));

    this.server = server;

    await new Promise<void>((resolve) => server.listen(port, resolve));

    const address: string | AddressInfo | null = server.address();

    if (!isAddressInfo(address)) throw new Error('The GitHub fake is not listening on a port');

    const url: string = `http://127.0.0.1:${address.port}`;

    return url;
  }

  // NOTE: for integration tests: on GITHUB_API_URL's port, where the running forge calls GitHub
  async serve(): Promise<void> {
    const apiUrl: string | undefined = process.env.GITHUB_API_URL;

    if (!apiUrl) throw new Error('GITHUB_API_URL is not set');

    const port: number = Number(new URL(apiUrl).port);

    await this.start(port);
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()) ?? resolve());
  }

  reset(): void {
    this.requests.length = 0;
    this.pulls.clear();
    this.releases = [];
    this.files.clear();
    this.tokens = 0;
    this.isOrg = true;
    this.tokenTtlMs = TOKEN_TTL_MS;
    this.clockBehind = 0;
    this.mergeHold = undefined;
    this.revokedTokens = 0;
  }

  // NOTE: refuses every installation token minted so far, as after the App was reinstalled
  revokeTokens(): void {
    this.revokedTokens = this.tokens;
  }

  // NOTE: holds every merge call until the answered function is called, to race forge's own merge
  holdMerges(): () => void {
    const { promise, resolve }: PromiseWithResolvers<void> = Promise.withResolvers<void>();

    this.mergeHold = promise;

    return (): void => {
      this.mergeHold = undefined;
      resolve();
    };
  }

  setPull(repo: string, number: number, pull: Partial<FakePullRequest>): void {
    this.pulls.set(keyOf(repo, number), { ...this.getPullState(repo, number), ...pull });
  }

  getPullState(repo: string, number: number): FakePullRequest {
    const pull: FakePullRequest = this.pulls.get(keyOf(repo, number)) ?? {
      title: `feat: pull request ${number}`,
      draft: false,
      merged: false,
      state: 'open',
      author: BOT_LOGIN,
      headRepo: repo,
      checks: { contexts: [checkRun('test')] },
      sha: 'a'.repeat(40),
    };

    return pull;
  }

  // NOTE: the bodies of the merge calls for a pull request, by the lower-cased path forge calls
  mergesOf({ repository, number }: PullRequestRef): (FakeBody | undefined)[] {
    const merges: FakeRequest[] = this.requestsTo(
      'PUT',
      repository.toLowerCase(),
      number,
      '/merge',
    );

    const bodies: (FakeBody | undefined)[] = merges.map(({ body }) => body);

    return bodies;
  }

  // NOTE: the requests to one pull request's path, e.g. 'PUT' and '/merge'
  requestsTo(method: string, repo: string, number: number, suffix: string = ''): FakeRequest[] {
    const path: string = `/repos/${repo}/pulls/${number}${suffix}`;
    const matching: FakeRequest[] = this.requests.filter(
      (request) => request.method === method && request.path.toLowerCase().endsWith(path),
    );

    return matching;
  }

  // NOTE: the id of the App a request came from: its JWT's, or that of the App its installation token was minted for
  appOf({ authorization = '' }: FakeRequest): string {
    const minted: string | undefined = authorization.match(MINTED_TOKEN)?.[1];
    const mints: FakeRequest[] = this.requests.filter(({ path }) =>
      path.endsWith('/access_tokens'),
    );
    const signed: string = (minted && mints[Number(minted) - 1].authorization) || authorization;
    const [, payload]: string[] = signed.replace('Bearer ', '').split('.');
    const { iss }: { iss: string } = JSON.parse(Buffer.from(payload, 'base64url').toString());

    return iss;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body: FakeBody | undefined = await readBody(req);
    const url: URL = new URL(req.url ?? '/', 'http://github');
    const method: string = req.method ?? 'GET';
    const authorization: string | undefined = req.headers.authorization;

    this.requests.push({
      method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      accept: req.headers.accept,
      authorization,
      body,
    });

    if (isMerge(method)) await this.mergeHold;

    const reply: Reply = this.isRevoked(authorization)
      ? BAD_CREDENTIALS
      : this.findReply(method, url.pathname, body);

    const json: string = isRaw(req) ? String(reply.body) : JSON.stringify(reply.body);

    res.statusCode = reply.status;
    res.setHeader(Headers.CONTENT_TYPE, Common.JSON_TYPE);
    res.setHeader('Date', new Date(Date.now() - this.clockBehind).toUTCString());
    res.end(json);
  }

  private findReply(method: string, path: string, body?: FakeBody): Reply {
    const route: Route | undefined = this.routes.find(
      (r) => r.method === method && r.pattern.test(path),
    );

    const match: RegExpMatchArray | null = route ? path.match(route.pattern) : null;
    const reply: Reply = route && match ? route.handle(match, body) : NOT_FOUND;

    return reply;
  }

  // NOTE: an unknown token is never revoked: NaN compares false
  private isRevoked(authorization?: string): boolean {
    const digits: string | undefined = authorization?.match(MINTED_TOKEN)?.[1];
    const minted: number = Number(digits);
    const revoked: boolean = minted <= this.revokedTokens;

    return revoked;
  }

  private orgInstallation(): Reply {
    const reply: Reply = this.isOrg ? this.installation() : NOT_FOUND;

    return reply;
  }

  private installation(): Reply {
    return { status: HttpStatusCodes.OK, body: { id: INSTALLATION_ID } };
  }

  private accessToken(): Reply {
    this.tokens++;

    const expiresMs: number = Date.now() + this.tokenTtlMs;
    const expires_at: string = new Date(expiresMs).toISOString();

    return { status: HttpStatusCodes.CREATED, body: { token: `token-${this.tokens}`, expires_at } };
  }

  private getPull([, repo, number]: RegExpMatchArray): Reply {
    const pull: FakePullRequest = this.getPullState(repo, Number(number));
    const node_id: string = `PR_${repo}#${number}`;

    if (pull.failRead)
      return { status: HttpStatusCodes.BAD_GATEWAY, body: { message: 'Server Error' } };

    this.nodes.set(node_id, [repo, Number(number)]);

    return {
      status: HttpStatusCodes.OK,
      body: {
        number: Number(number),
        node_id,
        title: pull.title,
        body: pull.body ?? null,
        draft: pull.draft,
        merged: pull.merged,
        merged_by: pull.mergedBy ? { login: pull.mergedBy } : null,
        merged_at: pull.merged ? (pull.mergedAt ?? new Date().toISOString()) : null,
        state: pull.state,
        user: { login: pull.author },
        head: { repo: pull.headRepo && { full_name: pull.headRepo } },
        base: { repo: { full_name: repo } },
      },
    };
  }

  // NOTE: by the ref of the request being answered, the last one recorded
  private getFile(): Reply {
    const ref: string = this.requests.at(-1)?.query.ref ?? '';
    const text: string | undefined = this.files.get(ref);
    const reply: Reply = text ? { status: HttpStatusCodes.OK, body: text } : NOT_FOUND;

    return reply;
  }

  private app(): Reply {
    const reply: Reply = { status: HttpStatusCodes.OK, body: { slug: APP_SLUG } };

    return reply;
  }

  private updatePull([, repo, number]: RegExpMatchArray, body?: FakeBody): Reply {
    const pull: FakePullRequest = this.getPullState(repo, Number(number));

    if (pull.failClose)
      return { status: HttpStatusCodes.BAD_GATEWAY, body: { message: 'Server Error' } };

    this.setPull(repo, Number(number), { state: body?.state });

    return { status: HttpStatusCodes.OK, body: { number: Number(number), state: body?.state } };
  }

  private mergePull([, repo, number]: RegExpMatchArray): Reply {
    const pull: FakePullRequest = this.getPullState(repo, Number(number));

    if (pull.mergedAnyway) this.setPull(repo, Number(number), { merged: true, state: 'closed' });

    if (pull.failMerge)
      return { status: pull.failMerge.status, body: { message: pull.failMerge.message } };

    this.setPull(repo, Number(number), { merged: true, state: 'closed' });

    return {
      status: HttpStatusCodes.OK,
      body: { merged: true, message: 'Pull Request successfully merged' },
    };
  }

  // NOTE: the cursor is the index of the first context of the page
  private getChecks({ owner, name, number, after }: NonNullable<FakeBody['variables']>): Reply {
    const {
      checks,
      sha,
      failRead,
      state,
      merged,
      draft: isDraft,
    }: FakePullRequest = this.getPullState(`${owner}/${name}`, Number(number));

    if (failRead) return { status: HttpStatusCodes.BAD_GATEWAY, body: { message: 'Server Error' } };

    const { contexts, suites = [], pageSize = 100, errors }: FakeChecks = checks;
    const start: number = Number(after ?? 0);
    const end: number = start + pageSize;
    const openState: PullState = state === 'open' ? 'OPEN' : 'CLOSED';
    const pullState: PullState = merged ? 'MERGED' : openState;
    const commit: GitHubCheckedCommit = {
      oid: sha,
      checkSuites: { totalCount: checks.suiteCount ?? suites.length, nodes: suites },
      statusCheckRollup: contexts.length
        ? {
            contexts: {
              pageInfo: { hasNextPage: end < contexts.length, endCursor: String(end) },
              nodes: contexts.slice(start, end),
            },
          }
        : null,
    };

    return {
      status: HttpStatusCodes.OK,
      body: {
        data: {
          repository: {
            pullRequest: { state: pullState, isDraft, commits: { nodes: [{ commit }] } },
          },
        },
        ...(errors && { errors }),
      },
    };
  }

  private getReviews({ owner, name, number }: NonNullable<FakeBody['variables']>): Reply {
    const {
      state,
      merged,
      sha,
      failRead,
      base: baseRefName = 'main',
      mergeable = 'MERGEABLE',
      reviews = [],
      earlier = [],
    }: FakePullRequest = this.getPullState(`${owner}/${name}`, Number(number));

    if (failRead) return { status: HttpStatusCodes.BAD_GATEWAY, body: { message: 'Server Error' } };

    const openState: PullState = state === 'open' ? 'OPEN' : 'CLOSED';
    const pullRequest = {
      state: merged ? 'MERGED' : openState,
      headRefOid: sha,
      baseRefName,
      mergeable,
      latestOpinionatedReviews: { nodes: reviews },
      reviews: {
        nodes: [...earlier, ...reviews].filter(({ state: sent }) => sent === 'CHANGES_REQUESTED'),
      },
    };

    return { status: HttpStatusCodes.OK, body: { data: { repository: { pullRequest } } } };
  }

  private graphql(body?: FakeBody): Reply {
    if (body?.variables && body.query?.includes('latestOpinionatedReviews'))
      return this.getReviews(body.variables);

    if (body?.variables?.number) return this.getChecks(body.variables);

    const node: [string, number] | undefined = this.nodes.get(body?.variables?.id ?? '');

    if (!node)
      return {
        status: HttpStatusCodes.OK,
        body: { errors: [{ message: 'Could not resolve to a node' }] },
      };

    const { readyChecks }: FakePullRequest = this.getPullState(node[0], node[1]);

    this.setPull(node[0], node[1], { draft: false, ...(readyChecks && { checks: readyChecks }) });

    return {
      status: HttpStatusCodes.OK,
      body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } },
    };
  }
}

function keyOf(repo: string, number: number): string {
  const key: string = `${repo.toLowerCase()}#${number}`;

  return key;
}

// NOTE: only the merge call is a PUT
function isMerge(method: string): boolean {
  const merge: boolean = method === 'PUT';

  return merge;
}

// NOTE: a file asked for as it is
function isRaw({ headers }: IncomingMessage): boolean {
  const raw: boolean = headers.accept === GitHub.ACCEPT_RAW;

  return raw;
}

function isAddressInfo(address: string | AddressInfo | null): address is AddressInfo {
  const isInfo: boolean = typeof address === 'object' && address !== null;

  return isInfo;
}

async function readBody(req: IncomingMessage): Promise<FakeBody | undefined> {
  const chunks: Buffer[] = [];

  for await (const chunk of req) chunks.push(chunk);

  const text: string = Buffer.concat(chunks).toString();
  const body: FakeBody | undefined = text ? JSON.parse(text) : undefined;

  return body;
}

export default new GitHubFake();
