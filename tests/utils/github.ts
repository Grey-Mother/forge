import { createServer, IncomingMessage, Server, ServerResponse } from 'http';
import { Common, Headers } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { AddressInfo } from 'net';
import dotenv from 'dotenv';

dotenv.config({ path: `.env`, quiet: true });

/*
  NOTE: a fake GitHub for forge's GitHub client, served over HTTP from the test process. Unit tests
  start their own on any port; integration tests serve() the default one on the port of
  GITHUB_API_URL, so the running forge calls it. It accepts any token and records every request. A pull request it was not told about
  is open, not a draft, and merges.
 */

const INSTALLATION_ID: number = 42;

export interface FakePullRequest {
  title: string;
  draft: boolean;
  merged: boolean;
  state: 'open' | 'closed';
  // NOTE: the status and message the merge call answers instead of merging
  failMerge?: { status: number; message: string };
  // NOTE: the merge call fails, yet the pull request is merged (another replica or a person)
  mergedAnyway?: boolean;
  failClose?: boolean;
}

// NOTE: a JSON body forge sends; only the fields the fake reads are named
export interface FakeBody {
  state?: FakePullRequest['state'];
  variables?: { id?: string };
  [field: string]: unknown;
}

export interface FakeRequest {
  method: string;
  path: string;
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
  // NOTE: GitHub Enterprise paths carry a prefix (/api/v3, /api/graphql), so routes match the end
  private readonly routes: Route[] = [
    {
      method: 'GET',
      pattern: /\/orgs\/[^/]+\/installation$/,
      handle: () => this.orgInstallation(),
    },
    { method: 'GET', pattern: /\/users\/[^/]+\/installation$/, handle: () => this.installation() },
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
  tokenTtlMs: number = 3_600_000;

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
    this.tokens = 0;
    this.isOrg = true;
    this.tokenTtlMs = 3_600_000;
    this.mergeHold = undefined;
    this.revokedTokens = 0;
  }

  // NOTE: refuses every installation token minted so far, as after the App was reinstalled
  revokeTokens(): void {
    this.revokedTokens = this.tokens;
  }

  // NOTE: holds every merge call until the answered function is called, to race forge's own merge
  holdMerges(): () => void {
    const { promise, resolve } = Promise.withResolvers<void>();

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
    };

    return pull;
  }

  // NOTE: the requests to one pull request's path, e.g. 'PUT' and '/merge'
  requestsTo(method: string, repo: string, number: number, suffix: string = ''): FakeRequest[] {
    const path: string = `/repos/${repo}/pulls/${number}${suffix}`;
    const matching: FakeRequest[] = this.requests.filter(
      (request) => request.method === method && request.path.toLowerCase().endsWith(path),
    );

    return matching;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body: FakeBody | undefined = await readBody(req);
    const path: string = new URL(req.url ?? '/', 'http://github').pathname;
    const method: string = req.method ?? 'GET';
    const route: Route | undefined = this.routes.find(
      (r) => r.method === method && r.pattern.test(path),
    );

    const match: RegExpMatchArray | null = route ? path.match(route.pattern) : null;

    this.requests.push({ method, path, authorization: req.headers.authorization, body });

    // NOTE: only the merge call is a PUT
    if (method === 'PUT') await this.mergeHold;

    if (this.isRevoked(req.headers.authorization)) {
      res.statusCode = HttpStatusCodes.UNAUTHORIZED;
      res.end(JSON.stringify({ message: 'Bad credentials' }));

      return;
    }

    const reply: Reply =
      route && match
        ? route.handle(match, body)
        : { status: HttpStatusCodes.NOT_FOUND, body: { message: 'Not Found' } };

    res.statusCode = reply.status;
    res.setHeader(Headers.CONTENT_TYPE, Common.JSON_TYPE);
    res.end(JSON.stringify(reply.body));
  }

  private isRevoked(authorization?: string): boolean {
    const minted: number = Number(authorization?.match(/^Bearer token-(\d+)$/)?.[1] ?? 0);
    const revoked: boolean = minted > 0 && minted <= this.revokedTokens;

    return revoked;
  }

  private orgInstallation(): Reply {
    return this.isOrg
      ? this.installation()
      : { status: HttpStatusCodes.NOT_FOUND, body: { message: 'Not Found' } };
  }

  private installation(): Reply {
    return { status: HttpStatusCodes.OK, body: { id: INSTALLATION_ID } };
  }

  private accessToken(): Reply {
    this.tokens++;

    const expires_at: string = new Date(Date.now() + this.tokenTtlMs).toISOString();

    return { status: HttpStatusCodes.CREATED, body: { token: `token-${this.tokens}`, expires_at } };
  }

  private getPull([, repo, number]: RegExpMatchArray): Reply {
    const pull: FakePullRequest = this.getPullState(repo, Number(number));
    const node_id: string = `PR_${repo}#${number}`;

    this.nodes.set(node_id, [repo, Number(number)]);

    return {
      status: HttpStatusCodes.OK,
      body: {
        number: Number(number),
        node_id,
        title: pull.title,
        draft: pull.draft,
        merged: pull.merged,
        state: pull.state,
      },
    };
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

  private graphql(body?: FakeBody): Reply {
    const node: [string, number] | undefined = this.nodes.get(body?.variables?.id ?? '');

    if (!node)
      return {
        status: HttpStatusCodes.OK,
        body: { errors: [{ message: 'Could not resolve to a node' }] },
      };

    this.setPull(node[0], node[1], { draft: false });

    return {
      status: HttpStatusCodes.OK,
      body: { data: { markPullRequestReadyForReview: { clientMutationId: null } } },
    };
  }
}

function keyOf(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`;
}

function isAddressInfo(address: string | AddressInfo | null): address is AddressInfo {
  return typeof address === 'object' && address !== null;
}

async function readBody(req: IncomingMessage): Promise<FakeBody | undefined> {
  const chunks: Buffer[] = [];

  for await (const chunk of req) chunks.push(chunk);

  const text: string = Buffer.concat(chunks).toString();
  const body: FakeBody | undefined = text ? JSON.parse(text) : undefined;

  return body;
}

export default new GitHubFake();
