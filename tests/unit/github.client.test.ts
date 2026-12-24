import { GitHubClient, toGraphqlUrl, toPem } from '../../src/integrations/github/github.client';
import { GitHubPullRequest } from '../../src/integrations/github/github.types';
import { generateKeyPairSync, createVerify, KeyObject } from 'crypto';
import { BOT_LOGIN, GitHubFake, FakeRequest, FakeChecks, checkRun } from '../utils/github';
import {
  GitHubCheckSuite,
  PullRequestChecks,
  GitHubStatusContext,
} from '../../src/integrations/github/github.types';
import HttpStatusCodes from 'http-status-codes';
import { vi } from 'vitest';

const env: Record<string, string | number> = vi.hoisted(() => ({
  GITHUB_API_URL: '',
  GITHUB_APP_ID: '1234',
  GITHUB_ORG: 'grey-mother',
  GITHUB_APP_PRIVATE_KEY: '',
  HTTP_TIMEOUT: 5_000,
}));

// NOTE: env.ts hard-exits when a var is missing (no .env in CI)
vi.mock('../../src/helpers/env', () => ({ env }));

describe('GitHubClient', function () {
  const github: GitHubFake = new GitHubFake();
  const repo: string = 'grey-mother/forge';
  let publicKey: KeyObject;
  let pem: string;
  let baseUrl: string;

  // NOTE: the claims of the App JWT the request was signed with, after checking its signature
  function claimsOf({ authorization }: FakeRequest): Record<string, number | string> {
    const jwt: string = (authorization ?? '').replace('Bearer ', '');
    const [header, payload, signature]: string[] = jwt.split('.');
    const signed: string = `${header}.${payload}`;
    const verified: boolean = createVerify('RSA-SHA256')
      .update(signed)
      .verify(publicKey, signature, 'base64url');

    const headerJson: string = Buffer.from(header, 'base64url').toString();
    const payloadJson: string = Buffer.from(payload, 'base64url').toString();
    const claims: Record<string, number | string> = JSON.parse(payloadJson);

    expect(verified).toBe(true);
    expect(JSON.parse(headerJson)).toEqual({ alg: 'RS256', typ: 'JWT' });

    return claims;
  }

  function tokenRequests(): FakeRequest[] {
    const requests: FakeRequest[] = github.requests.filter(({ path }) =>
      path.endsWith('/access_tokens'),
    );

    return requests;
  }

  beforeAll(async function () {
    const { privateKey, publicKey: key }: Record<'privateKey' | 'publicKey', KeyObject> =
      generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });

    pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    publicKey = key;
    // NOTE: as loadEnv.sh writes it: one line, with \n for its newlines
    env.GITHUB_APP_PRIVATE_KEY = pem.replaceAll('\n', '\\n');
    baseUrl = await github.start();
  });

  beforeEach(function () {
    github.reset();
    env.GITHUB_API_URL = baseUrl;
  });

  afterEach(function () {
    vi.useRealTimers();
  });

  afterAll(async function () {
    await github.stop();
  });

  it('should read a pull request as the installation, with an App JWT whose iat is backdated', async function () {
    const now: number = Math.floor(Date.now() / 1000);

    github.setPull(repo, 7, { title: 'feat: remove the flag', draft: true });

    const pull: GitHubPullRequest = await new GitHubClient().getPullRequest(repo, 7);

    expect(pull).toMatchObject({ number: 7, title: 'feat: remove the flag', draft: true });
    expect(github.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /orgs/grey-mother/installation',
      'POST /app/installations/42/access_tokens',
      'GET /repos/grey-mother/forge/pulls/7',
    ]);

    const { iat, exp, iss }: Record<string, number | string> = claimsOf(github.requests[0]);

    expect(iss).toBe('1234');
    expect(iat).toBeGreaterThanOrEqual(now - 61);
    expect(iat).toBeLessThanOrEqual(now - 59);
    expect(Number(exp) - Number(iat)).toBeLessThanOrEqual(600);
    expect(Number(exp)).toBeLessThanOrEqual(now + 600);
    expect(claimsOf(github.requests[1])).toEqual(claimsOf(github.requests[0]));
    expect(github.requests[2].authorization).toBe('Bearer token-1');
  });

  it('should find the installation of a personal account when the org lookup is 404', async function () {
    github.isOrg = false;

    await new GitHubClient().getPullRequest(repo, 7);

    expect(github.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /orgs/grey-mother/installation',
      'GET /users/grey-mother/installation',
      'POST /app/installations/42/access_tokens',
      'GET /repos/grey-mother/forge/pulls/7',
    ]);
  });

  it('should reuse the installation token, and get a new one shortly before it expires', async function () {
    const client: GitHubClient = new GitHubClient();
    const start: number = Date.now();

    vi.useFakeTimers({ now: start, toFake: ['Date'] });

    await client.getPullRequest(repo, 7);
    await client.getPullRequest(repo, 8);

    expect(tokenRequests()).toHaveLength(1);

    vi.setSystemTime(start + 54 * 60_000);
    await client.getPullRequest(repo, 9);

    expect(tokenRequests()).toHaveLength(1);

    vi.setSystemTime(start + 56 * 60_000);
    await client.getPullRequest(repo, 10);

    expect(tokenRequests()).toHaveLength(2);
    expect(github.requests.at(-1)?.authorization).toBe('Bearer token-2');
  });

  it('should drop a token GitHub refuses, and get a new one for the next call', async function () {
    const client: GitHubClient = new GitHubClient();

    await client.getPullRequest(repo, 7);
    github.revokeTokens();

    await expect(client.getPullRequest(repo, 8)).rejects.toMatchObject({
      response: { status: HttpStatusCodes.UNAUTHORIZED },
    });

    await client.getPullRequest(repo, 9);

    expect(tokenRequests()).toHaveLength(2);
    expect(github.requests.at(-1)?.authorization).toBe('Bearer token-2');
  });

  it.each([
    { name: 'a PEM on one line', key: (pem: string) => pem.replaceAll('\n', '\\n') },
    { name: 'a PEM', key: (pem: string) => pem },
    { name: 'a base64 PEM', key: (pem: string) => Buffer.from(pem).toString('base64') },
  ])('should read the private key as $name', function ({ key }) {
    expect(toPem(key(pem))).toBe(pem);
  });

  it("should read the App's bot login once, with the App JWT, and keep it", async function () {
    const client: GitHubClient = new GitHubClient();

    const logins: string[] = [await client.getBotLogin(), await client.getBotLogin()];

    expect(logins).toEqual([BOT_LOGIN, BOT_LOGIN]);
    expect(github.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /app']);
    expect(claimsOf(github.requests[0])).toMatchObject({ iss: '1234' });
  });

  it('should encode the owner and name of a repo in the API path', async function () {
    await new GitHubClient().getPullRequest('grey-mother/forge?x=1#..', 7);

    expect(github.requests.at(-1)?.path).toBe('/repos/grey-mother/forge%3Fx%3D1%23../pulls/7');
  });

  it('should squash-merge with the title as the commit title', async function () {
    await new GitHubClient().squashMerge(repo, 7, 'feat: remove the flag', 'abc');

    expect(github.requestsTo('PUT', repo, 7, '/merge')).toEqual([
      expect.objectContaining({
        body: { merge_method: 'squash', commit_title: 'feat: remove the flag', sha: 'abc' },
      }),
    ]);

    expect(github.getPullState(repo, 7).merged).toBe(true);
  });

  it('should throw the merge error GitHub answers', async function () {
    github.setPull(repo, 7, {
      failMerge: {
        status: HttpStatusCodes.METHOD_NOT_ALLOWED,
        message: 'Pull Request is not mergeable',
      },
    });

    await expect(new GitHubClient().squashMerge(repo, 7, 'feat: x', 'abc')).rejects.toMatchObject({
      response: {
        status: HttpStatusCodes.METHOD_NOT_ALLOWED,
        data: { message: 'Pull Request is not mergeable' },
      },
    });
  });

  it('should close a pull request', async function () {
    await new GitHubClient().closePullRequest(repo, 7);

    expect(github.requestsTo('PATCH', repo, 7)).toEqual([
      expect.objectContaining({ body: { state: 'closed' } }),
    ]);
  });

  it.each([
    { name: 'github.com', apiPath: '', graphqlPath: '/graphql' },
    { name: 'GitHub Enterprise', apiPath: '/api/v3', graphqlPath: '/api/graphql' },
  ])(
    'should mark a draft ready for review through GraphQL on $name',
    async function ({ apiPath, graphqlPath }) {
      env.GITHUB_API_URL = `${baseUrl}${apiPath}`;
      github.setPull(repo, 7, { draft: true });

      const client: GitHubClient = new GitHubClient();
      const { node_id }: GitHubPullRequest = await client.getPullRequest(repo, 7);

      await client.markReadyForReview(node_id);

      expect(github.requests.at(-1)).toMatchObject({
        method: 'POST',
        path: graphqlPath,
        authorization: 'Bearer token-1',
        body: { variables: { id: node_id } },
      });

      expect(github.requests.at(-2)?.path).toBe(`${apiPath}/repos/grey-mother/forge/pulls/7`);
      expect(github.getPullState(repo, 7).draft).toBe(false);
    },
  );

  it('should throw the errors of a GraphQL answer', async function () {
    await expect(new GitHubClient().markReadyForReview('PR_unknown')).rejects.toEqual(
      new Error('Could not resolve to a node'),
    );
  });

  it.each([
    { apiUrl: 'https://api.github.com', graphqlUrl: 'https://api.github.com/graphql' },
    { apiUrl: 'https://api.github.com/', graphqlUrl: 'https://api.github.com/graphql' },
    { apiUrl: 'https://github.acme.io/api/v3', graphqlUrl: 'https://github.acme.io/api/graphql' },
    { apiUrl: 'https://github.acme.io/api/v3/', graphqlUrl: 'https://github.acme.io/api/graphql' },
  ])('should derive $graphqlUrl from $apiUrl', function ({ apiUrl, graphqlUrl }) {
    expect(toGraphqlUrl(apiUrl)).toBe(graphqlUrl);
  });

  describe('When reading the checks of a pull request', function () {
    const passed: Pick<PullRequestChecks, 'status' | 'failed'> = { status: 'passed', failed: [] };
    const pending: Pick<PullRequestChecks, 'status' | 'failed'> = { status: 'pending', failed: [] };
    const lintFailed: Pick<PullRequestChecks, 'status' | 'failed'> = {
      status: 'failed',
      failed: [{ name: 'CI / lint', url: 'https://github.com/checks/lint' }],
    };

    // NOTE: a workflow run still queued, with a job
    const suite: GitHubCheckSuite = {
      status: 'QUEUED',
      conclusion: null,
      checkRuns: { totalCount: 1 },
      workflowRun: { url: 'https://github.com/runs/1', workflow: { name: 'CI' } },
    };

    function status(state: string): GitHubStatusContext {
      return { __typename: 'StatusContext', context: 'ci/build', state, targetUrl: null };
    }

    it.each<{
      name: string;
      checks: FakeChecks;
      expected: Pick<PullRequestChecks, 'status' | 'failed'>;
    }>([
      {
        name: 'passed when each succeeded, was neutral or was skipped',
        checks: {
          contexts: [
            checkRun('lint'),
            checkRun('docs', 'NEUTRAL'),
            checkRun('e2e', 'SKIPPED'),
            status('SUCCESS'),
          ],
        },
        expected: passed,
      },
      ...['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STALE'].map((conclusion) => ({
        name: `failed on ${conclusion}`,
        checks: { contexts: [checkRun('test'), checkRun('lint', conclusion)] },
        expected: lintFailed,
      })),
      {
        name: 'failed on a commit status that failed, without a link',
        checks: { contexts: [status('ERROR')] },
        expected: { status: 'failed', failed: [{ name: 'ci/build' }] },
      },
      {
        name: 'none without any',
        checks: { contexts: [] },
        expected: { status: 'none', failed: [] },
      },
      {
        name: 'none when an App left an empty suite queued',
        checks: {
          contexts: [],
          suites: [{ ...suite, checkRuns: { totalCount: 0 }, workflowRun: null }],
        },
        expected: { status: 'none', failed: [] },
      },
      {
        name: 'pending while one still runs, though another failed',
        checks: { contexts: [checkRun('lint', 'FAILURE'), checkRun('test', null)] },
        expected: pending,
      },
      {
        name: 'pending on a commit status not reported yet',
        checks: { contexts: [status('EXPECTED')] },
        expected: pending,
      },
      {
        name: 'pending while a suite may still add checks, though the listed ones finished',
        checks: {
          contexts: [checkRun('lint')],
          suites: [{ ...suite, status: 'IN_PROGRESS' }],
        },
        expected: pending,
      },
      {
        name: 'none when every check was skipped',
        checks: { contexts: [checkRun('lint', 'SKIPPED')] },
        expected: { status: 'none', failed: [] },
      },
      {
        name: 'pending while a workflow is queued with no job yet',
        checks: {
          contexts: [checkRun('lint')],
          suites: [{ ...suite, checkRuns: { totalCount: 0 } }],
        },
        expected: pending,
      },
      {
        name: 'failed when a workflow ended without a job',
        checks: {
          contexts: [checkRun('lint')],
          suites: [
            {
              ...suite,
              status: 'COMPLETED',
              conclusion: 'STARTUP_FAILURE',
              checkRuns: { totalCount: 0 },
            },
          ],
        },
        expected: { status: 'failed', failed: [{ name: 'CI', url: 'https://github.com/runs/1' }] },
      },
      {
        name: 'failed when only one of two Apps with one check name passed',
        checks: {
          contexts: [
            checkRun('build', 'FAILURE', {
              checkSuite: { app: { slug: 'one' }, workflowRun: null },
            }),
            checkRun('build', 'SUCCESS', {
              databaseId: 2,
              checkSuite: { app: { slug: 'two' }, workflowRun: null },
            }),
          ],
        },
        expected: {
          status: 'failed',
          failed: [{ name: 'build', url: 'https://github.com/checks/build' }],
        },
      },
      {
        name: 'passed when a failed check passed once it ran again, in any order',
        checks: {
          contexts: [
            checkRun('lint', 'SUCCESS', { databaseId: 9 }),
            checkRun('lint', 'FAILURE', { databaseId: 5 }),
          ],
        },
        expected: passed,
      },
      {
        name: 'pending when a failed check is queued again',
        checks: {
          contexts: [
            checkRun('lint', 'FAILURE', { databaseId: 5 }),
            checkRun('lint', null, { databaseId: 9 }),
          ],
        },
        expected: pending,
      },
      {
        name: 'failed when it failed for the push and passed for the pull request',
        checks: {
          contexts: [
            checkRun('lint', 'FAILURE', { databaseId: 5 }),
            checkRun('lint', 'SUCCESS', {
              databaseId: 9,
              checkSuite: {
                app: { slug: 'github-actions' },
                workflowRun: { event: 'pull_request', workflow: { databaseId: 1, name: 'CI' } },
              },
            }),
          ],
        },
        expected: lintFailed,
      },
      {
        name: 'failed when only the last page has the failed one',
        checks: {
          contexts: [checkRun('test'), checkRun('docs'), checkRun('lint', 'FAILURE')],
          pageSize: 1,
        },
        expected: lintFailed,
      },
    ])('should answer $name', async function ({ checks, expected }) {
      github.setPull(repo, 7, { checks, sha: 'abc' });

      await expect(new GitHubClient().getChecks(repo, 7)).resolves.toEqual({
        sha: 'abc',
        open: true,
        ...expected,
      });
    });

    it('should throw the errors of an answer that has data too', async function () {
      const checks: FakeChecks = {
        contexts: [checkRun('lint')],
        errors: [{ message: 'Resource not accessible by integration' }],
      };

      github.setPull(repo, 7, { checks });

      await expect(new GitHubClient().getChecks(repo, 7)).rejects.toThrow(
        'Resource not accessible by integration',
      );
    });
  });
});
