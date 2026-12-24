import { GitHubClient, toGraphqlUrl, toPem } from '../../src/integrations/github/github.client';
import { GitHubAppSettings, GitHubPullRequest } from '../../src/integrations/github/github.types';
import { generateKeyPairSync, createVerify, KeyObject } from 'crypto';
import { BOT_LOGIN, GitHubFake, FakeRequest } from '../utils/github';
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
    await new GitHubClient(app).squashMerge(repo, 7, 'feat: remove the flag');

    expect(github.requestsTo('PUT', repo, 7, '/merge')).toEqual([
      expect.objectContaining({
        body: { merge_method: 'squash', commit_title: 'feat: remove the flag' },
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

    await expect(new GitHubClient(app).squashMerge(repo, 7, 'feat: x')).rejects.toMatchObject({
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
});
