import { GitHubClient, toGraphqlUrl, toPem } from '../../src/integrations/github/github.client';
import { GitHubAppSettings, GitHubPullRequest } from '../../src/integrations/github/github.types';
import { generateKeyPairSync, createVerify, KeyObject } from 'crypto';
import {
  BOT_LOGIN,
  GitHubFake,
  FakeRequest,
  FakeChecks,
  checkRun,
  workflowRun,
  review,
} from '../utils/github';
import {
  GitHubCheckRun,
  GitHubCheckSuite,
  PullRequestChecks,
  PullRequestReviews,
  GitHubStatusContext,
} from '../../src/integrations/github/github.types';
import { GitHubRelease } from '../../src/integrations/github/github.types';
import { GitHub } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { vi } from 'vitest';

const env: Record<string, string | number> = vi.hoisted(() => ({
  GITHUB_API_URL: '',
  HTTP_TIMEOUT: 5_000,
}));

// NOTE: one organization's App; the key is made in beforeAll
const app: GitHubAppSettings = { name: 'grey-mother', appId: '1234', privateKey: '' };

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
    app.privateKey = pem.replaceAll('\n', '\\n');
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

    const pull: GitHubPullRequest = await new GitHubClient(app).getPullRequest(repo, 7);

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

  it('should read the body of a pull request', async function () {
    github.setPull(repo, 7, { body: '## Summary' });

    const { body }: GitHubPullRequest = await new GitHubClient(app).getPullRequest(repo, 7);

    expect(body).toBe('## Summary');
  });

  it('should list one page of the releases', async function () {
    const release: GitHubRelease = {
      tag_name: 'v1.2.0',
      draft: false,
      published_at: '2026-12-30T10:00:00Z',
      html_url: 'https://github.com/grey-mother/forge/releases/tag/v1.2.0',
    };

    github.releases = [release];

    const releases: GitHubRelease[] = await new GitHubClient(app).listReleases(repo);

    expect(releases).toEqual([release]);
    expect(github.requests.at(-1)).toMatchObject({
      method: 'GET',
      path: '/repos/grey-mother/forge/releases',
      query: { per_page: '100' },
      authorization: 'Bearer token-1',
    });
  });

  it('should read a file at a ref as text, also when it looks like JSON', async function () {
    github.files.set('v1.2.0', '{"name": "forge"}');

    const text: string = await new GitHubClient(app).getFile(repo, 'chart/Chart.yaml', 'v1.2.0');

    expect(text).toBe('{"name": "forge"}');
    expect(github.requests.at(-1)).toMatchObject({
      method: 'GET',
      path: '/repos/grey-mother/forge/contents/chart/Chart.yaml',
      query: { ref: 'v1.2.0' },
      accept: 'application/vnd.github.raw+json',
      authorization: 'Bearer token-1',
    });
  });

  it('should throw for a file that is not there', async function () {
    await expect(
      new GitHubClient(app).getFile(repo, 'chart/Chart.yaml', 'v9.9.9'),
    ).rejects.toMatchObject({ response: { status: HttpStatusCodes.NOT_FOUND } });
  });

  it('should find the installation of a personal account when the org lookup is 404', async function () {
    github.isOrg = false;

    await new GitHubClient(app).getPullRequest(repo, 7);

    expect(github.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /orgs/grey-mother/installation',
      'GET /users/grey-mother/installation',
      'POST /app/installations/42/access_tokens',
      'GET /repos/grey-mother/forge/pulls/7',
    ]);
  });

  it('should reuse the installation token, and get a new one shortly before it expires', async function () {
    const client: GitHubClient = new GitHubClient(app);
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
    const client: GitHubClient = new GitHubClient(app);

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
    const client: GitHubClient = new GitHubClient(app);

    const logins: string[] = [await client.getBotLogin(), await client.getBotLogin()];

    expect(logins).toEqual([BOT_LOGIN, BOT_LOGIN]);
    expect(github.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /app']);
    expect(claimsOf(github.requests[0])).toMatchObject({ iss: '1234' });
  });

  it('should encode the owner and name of a repo in the API path', async function () {
    await new GitHubClient(app).getPullRequest('grey-mother/forge?x=1#..', 7);

    expect(github.requests.at(-1)?.path).toBe('/repos/grey-mother/forge%3Fx%3D1%23../pulls/7');
  });

  it('should squash-merge with the title as the commit title', async function () {
    await new GitHubClient(app).squashMerge(repo, 7, 'feat: remove the flag', 'abc');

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

    await expect(
      new GitHubClient(app).squashMerge(repo, 7, 'feat: x', 'abc'),
    ).rejects.toMatchObject({
      response: {
        status: HttpStatusCodes.METHOD_NOT_ALLOWED,
        data: { message: 'Pull Request is not mergeable' },
      },
    });
  });

  it('should close a pull request', async function () {
    await new GitHubClient(app).closePullRequest(repo, 7);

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

      const client: GitHubClient = new GitHubClient(app);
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
    await expect(new GitHubClient(app).markReadyForReview('PR_unknown')).rejects.toEqual(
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

  describe('When reading the reviews of a pull request', function () {
    let client: GitHubClient;

    beforeEach(function () {
      client = new GitHubClient(app);
    });

    it("should answer what people decided, with a review's comments on files, and leave out the rest", async function () {
      const submittedAt: string = '2026-12-27T10:00:00Z';
      const old = { commit: { oid: 'b'.repeat(40) }, submittedAt };

      github.setPull('Grey-Mother/forge', 87, {
        reviews: [
          review('APPROVED', { submittedAt }),
          review('CHANGES_REQUESTED', {
            ...old,
            body: 'Two things ',
            comments: {
              totalCount: 52,
              nodes: [
                { path: 'src/app.ts', line: 7, body: 'Rename this' },
                { path: 'README.md', line: null, body: 'Update it' },
              ],
            },
          }),
          review('DISMISSED'),
          review('COMMENTED'),
          review('APPROVED', { author: { __typename: 'Bot', login: 'reviewer' } }),
          review('APPROVED', { author: null }),
        ],
      });

      await expect(client.getReviews('Grey-Mother/forge', 87)).resolves.toEqual({
        sha: 'a'.repeat(40),
        state: 'OPEN',
        base: 'main',
        mergeable: 'MERGEABLE',
        reviews: [
          {
            state: 'APPROVED',
            login: 'octocat',
            submitted: expect.closeTo(Date.parse(submittedAt), -4),
            current: true,
            comment: '',
          },
          {
            state: 'CHANGES_REQUESTED',
            login: 'octocat',
            submitted: expect.closeTo(Date.parse(submittedAt), -4),
            current: false,
            comment:
              'Two things\nsrc/app.ts:7: Rename this\nREADME.md: Update it\n50 more comments on files: read them on GitHub',
          },
        ],
      });
    });

    it.each([
      { mergeable: 'MERGEABLE' },
      { mergeable: 'CONFLICTING' },
      { mergeable: 'UNKNOWN' },
    ] as const)(
      'should answer the base branch and that it is $mergeable, in the same request',
      async function ({ mergeable }) {
        github.setPull('Grey-Mother/forge', 87, { base: 'develop', mergeable });

        await expect(client.getReviews('Grey-Mother/forge', 87)).resolves.toEqual({
          sha: 'a'.repeat(40),
          state: 'OPEN',
          base: 'develop',
          mergeable,
          reviews: [],
        });

        const queries: (string | undefined)[] = github.requests
          .filter(({ path }) => path.endsWith('/graphql'))
          .map(({ body }) => body?.query);

        expect(queries).toEqual([GitHub.REVIEWS_QUERY]);
        // NOTE: it also tells blocked, behind and unstable, which are not conflicts
        expect(GitHub.REVIEWS_QUERY).not.toContain('mergeStateStatus');
      },
    );

    it('should answer all that a person asked for, not only their latest request', async function () {
      github.setPull('Grey-Mother/forge', 87, {
        earlier: [review('CHANGES_REQUESTED', { body: 'Five things' })],
        reviews: [review('CHANGES_REQUESTED', { body: 'Also rename the endpoint' })],
      });

      const { reviews }: PullRequestReviews = await client.getReviews('Grey-Mother/forge', 87);

      expect(reviews.map(({ comment }) => comment)).toEqual([
        'Five things',
        'Also rename the endpoint',
      ]);
    });

    it('should leave out what a person asked for before they approved', async function () {
      github.setPull('Grey-Mother/forge', 87, {
        earlier: [review('CHANGES_REQUESTED', { body: 'Five things' })],
        reviews: [review('APPROVED')],
      });

      const { reviews }: PullRequestReviews = await client.getReviews('Grey-Mother/forge', 87);

      expect(reviews.map(({ state }) => state)).toEqual(['APPROVED']);
    });

    it("should answer when a review was sent by forge's clock, though GitHub's is behind", async function () {
      const minute: number = 60_000;
      const sent: number = Date.now();

      github.clockBehind = minute;
      github.setPull('Grey-Mother/forge', 87, {
        reviews: [review('APPROVED', { submittedAt: new Date(sent - minute).toISOString() })],
      });

      const { reviews }: PullRequestReviews = await client.getReviews('Grey-Mother/forge', 87);

      // NOTE: the Date header has whole seconds
      expect(Math.abs(reviews[0].submitted - sent)).toBeLessThan(2_000);
    });

    it('should ask GitHub only for the reviews of people who can push', async function () {
      await client.getReviews('Grey-Mother/forge', 87);

      expect(github.requests.at(-1)?.body?.query).toContain('writersOnly: true');
    });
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
      workflowRun: workflowRun(),
    };

    const ended: GitHubCheckSuite = { ...suite, status: 'COMPLETED', conclusion: 'SUCCESS' };

    // NOTE: a check of another run of the same workflow
    function inRun(databaseId: number): Partial<GitHubCheckRun> {
      const run: Partial<GitHubCheckRun> = {
        databaseId,
        checkSuite: { app: { slug: 'github-actions' }, workflowRun: workflowRun({ databaseId }) },
      };

      return run;
    }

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
      ...['EXPECTED', 'PENDING'].map((state) => ({
        name: `pending on a commit status that is ${state}`,
        checks: { contexts: [status(state)] },
        expected: pending,
      })),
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
        name: 'passed when a failed check passed in a later run, in any order',
        checks: {
          contexts: [checkRun('lint', 'SUCCESS', inRun(9)), checkRun('lint', 'FAILURE', inRun(5))],
        },
        expected: passed,
      },
      {
        name: 'pending when a failed check is queued in a later run',
        checks: {
          contexts: [checkRun('lint', 'FAILURE', inRun(5)), checkRun('lint', null, inRun(9))],
        },
        expected: pending,
      },
      {
        name: 'failed when one of two jobs with one name in a run failed, whichever came first',
        checks: {
          contexts: [
            checkRun('lint', 'FAILURE', { databaseId: 5 }),
            checkRun('lint', 'SUCCESS', { databaseId: 9 }),
          ],
        },
        expected: lintFailed,
      },
      {
        name: 'failed when a later run only skipped the failed check',
        checks: {
          contexts: [
            checkRun('lint', 'FAILURE', inRun(5)),
            checkRun('lint', 'SKIPPED', inRun(9)),
            checkRun('test'),
          ],
        },
        expected: lintFailed,
      },
      {
        name: 'passed when a run was cancelled for a newer one that passed',
        checks: {
          contexts: [
            checkRun('matrix', 'CANCELLED', inRun(5)),
            checkRun('matrix (1)', 'SUCCESS', inRun(9)),
          ],
          suites: [
            {
              ...ended,
              conclusion: 'CANCELLED',
              checkRuns: { totalCount: 0 },
              workflowRun: workflowRun({ databaseId: 5 }),
            },
            { ...ended, workflowRun: workflowRun({ databaseId: 9 }) },
          ],
        },
        expected: passed,
      },
      {
        name: 'failed when a run was cancelled and the newer one was skipped',
        checks: {
          contexts: [
            checkRun('lint', 'CANCELLED', inRun(5)),
            checkRun('lint', 'SKIPPED', inRun(9)),
          ],
          suites: [
            { ...ended, conclusion: 'SKIPPED', workflowRun: workflowRun({ databaseId: 9 }) },
          ],
        },
        expected: lintFailed,
      },
      {
        name: 'failed, its name on one line and cut',
        checks: {
          contexts: [
            checkRun(
              `a
## b${'c'.repeat(300)}`,
              'FAILURE',
              { detailsUrl: null },
            ),
          ],
        },
        expected: { status: 'failed', failed: [{ name: `CI / a ## b${'c'.repeat(189)}` }] },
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
                workflowRun: workflowRun({ event: 'pull_request' }),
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

      await expect(new GitHubClient(app).getChecks(repo, 7)).resolves.toEqual({
        sha: 'abc',
        state: 'OPEN',
        draft: false,
        ...expected,
      });
    });

    it('should throw when the commit has more check suites than one page', async function () {
      github.setPull(repo, 7, { checks: { contexts: [checkRun('lint')], suiteCount: 101 } });

      await expect(new GitHubClient(app).getChecks(repo, 7)).rejects.toThrow('more check suites');
    });

    // NOTE: the fake answers whatever is asked, so only this holds the query to what toChecks needs
    it('should ask for every page of the last commit', async function () {
      await new GitHubClient(app).getChecks(repo, 7);

      const query: unknown = github.requests.at(-1)?.body?.query;

      expect(query).toContain('commits(last: 1)');
      expect(query).toContain('isDraft');
      expect(query).toContain('contexts(first: 100, after: $after)');
      expect(query).toContain('checkSuites(first: 100)');
      expect(query).toContain('name status conclusion detailsUrl');
    });

    it('should throw the errors of an answer that has data too', async function () {
      const checks: FakeChecks = {
        contexts: [checkRun('lint')],
        errors: [{ message: 'Resource not accessible by integration' }],
      };

      github.setPull(repo, 7, { checks });

      await expect(new GitHubClient(app).getChecks(repo, 7)).rejects.toThrow(
        'Resource not accessible by integration',
      );
    });
  });
});
