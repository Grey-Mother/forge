import { AiCredentialsService } from '../../src/servers/ai-credentials/ai-credentials.service';
import { buildPullRequest, buildPipeline, buildTicket, buildGate } from '../utils/builders';
import { AiCredentialsModel } from '../../src/servers/ai-credentials/ai-credentials.model';
import { PipelineTicket, OpenGate } from '../../src/servers/tickets/tickets.types';
import { PullRequestRow } from '../../src/integrations/postgres/postgres.types';
import { ArtifactsModel } from '../../src/servers/artifacts/artifacts.model';
import { KafkaProducer } from '../../src/integrations/kafka/kafka.producer';
import { buildPipelineTicket, buildRunSummary } from '../utils/builders';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { BudgetService } from '../../src/servers/budget/budget.service';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import { Gate, Ticket } from '../../src/servers/tickets/tickets.types';
import { generateKeyPairSync, KeyObject, randomUUID } from 'crypto';
import { logger } from '../../src/helpers/logger';
import { FakePullRequest, FakeRequest, GitHubFake, BOT_LOGIN } from '../utils/github';
import { McpServersService } from '../../src/servers/mcp-servers/mcp-servers.service';
import { McpServersModel } from '../../src/servers/mcp-servers/mcp-servers.model';
import { buildModelsService } from '../utils/models';
import { checkRun, review } from '../utils/github';
import { Mock, vi } from 'vitest';

const env: Record<string, string | number> = vi.hoisted(() => ({
  GITHUB_API_URL: '',
  HTTP_TIMEOUT: 5_000,
}));

// NOTE: env.ts hard-exits when a var is missing (no .env in CI)
vi.mock('../../src/helpers/env', () => ({ env }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('TicketsPullRequests', function () {
  const github: GitHubFake = new GitHubFake();
  const model: Record<
    | 'getById'
    | 'getByIdForUpdate'
    | 'listMergePending'
    | 'listPullRequests'
    | 'listGates'
    | 'setMerged'
    | 'setMergeError'
    | 'setChecks'
    | 'touch'
    | 'transaction'
    | 'updateState',
    Mock
  > = {
    getById: vi.fn(),
    getByIdForUpdate: vi.fn(),
    listMergePending: vi.fn(),
    listPullRequests: vi.fn(),
    listGates: vi.fn(),
    setMerged: vi.fn(),
    setMergeError: vi.fn(),
    setChecks: vi.fn(),
    touch: vi.fn(),
    transaction: vi.fn(),
    updateState: vi.fn(),
  };

  const log: Record<string, string> = { ticket_id: randomUUID(), ticket_key: 'GM-123' };
  // NOTE: the pull request merge, close and sweep of TicketsService, now private, as the cases call them
  let pullRequests: {
    merge: (log: object, ticketId: string) => Promise<boolean>;
    close: (log: object, ticketId: string) => Promise<void>;
    sweep: (cutoff: number) => Promise<void>;
  };
  let ticketId: string;
  let privateKey: string;

  // NOTE: the ticket's pull requests, as the model lists them
  function lists(...pulls: PullRequestRow[]): void {
    model.listPullRequests.mockResolvedValue(pulls);
  }

  beforeAll(async function () {
    const { privateKey: key }: Record<'privateKey', KeyObject> = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });

    privateKey = key.export({ type: 'pkcs8', format: 'pem' }).toString();
    env.GITHUB_API_URL = await github.start();
  });

  beforeEach(function () {
    vi.resetAllMocks();
    github.reset();
    model.getById.mockResolvedValue(buildTicket({ id: ticketId, station: 'review' }));
    model.listGates.mockResolvedValue([]);

    ticketId = randomUUID();
    const service: TicketsService = new TicketsService(
      model as unknown as TicketsModel,
      {} as ArtifactsModel,
      {} as KafkaProducer,
      new GitHubApps(
        [
          { name: 'Grey-Mother', appId: '1234', privateKey },
          { name: 'second-org', appId: '5678', privateKey },
        ],
        'grey-mother',
      ),
      buildPipeline(),
      {} as BudgetService,
      new AiCredentialsService({} as AiCredentialsModel),
      new McpServersService({} as McpServersModel),
      buildModelsService(buildPipeline()),
    );

    pullRequests = {
      merge: (log: object, id: string): Promise<boolean> => service['pullRequestsMerge'](log, id),
      close: (log: object, id: string): Promise<void> => service['pullRequestsClose'](log, id),
      sweep: (cutoff: number): Promise<void> => service['sweepMerges'](cutoff),
    };
  });

  afterAll(async function () {
    await github.stop();
  });

  describe('When merging', function () {
    it('should squash-merge each pull request with its title and record it merged', async function () {
      const forge: PullRequestRow = buildPullRequest({
        repository: 'grey-mother/forge',
        number: 7,
      });

      const agent: PullRequestRow = buildPullRequest({
        repository: 'grey-mother/agent',
        number: 3,
      });

      lists(forge, agent);
      github.setPull('grey-mother/forge', 7, { title: 'feat: remove the flag' });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(model.listPullRequests).toHaveBeenCalledWith(ticketId);
      expect(github.requestsTo('PUT', 'grey-mother/forge', 7, '/merge')).toEqual([
        expect.objectContaining({
          body: {
            merge_method: 'squash',
            commit_title: 'feat: remove the flag',
            sha: 'a'.repeat(40),
          },
        }),
      ]);

      expect(github.requestsTo('PUT', 'grey-mother/agent', 3, '/merge')).toHaveLength(1);
      expect(model.setMerged.mock.calls).toEqual([[forge.id], [agent.id]]);
      expect(model.setMergeError).not.toHaveBeenCalled();
    });

    it('should answer not merged, and log it, when the ticket has no pull requests left', async function () {
      lists();

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        log,
        'The ticket has no pull requests left to merge',
      );

      expect(github.requests).toEqual([]);
    });

    it('should mark a draft ready and not merge it, as its checks start only then', async function () {
      const pull: PullRequestRow = buildPullRequest();

      lists(pull);
      github.setPull(pull.repository, pull.number, { draft: true });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.getPullState(pull.repository, pull.number)).toMatchObject({
        draft: false,
        merged: false,
      });

      expect(model.setChecks).toHaveBeenCalledExactlyOnceWith(
        pull.id,
        expect.objectContaining({ status: 'passed' }),
        expect.stringContaining('it was a draft'),
      );

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(github.getPullState(pull.repository, pull.number)).toMatchObject({
        draft: false,
        merged: true,
      });
    });

    it('should skip a pull request already recorded merged, and call GitHub for nothing', async function () {
      lists(buildPullRequest({ merged: Date.now() }));

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(github.requests).toEqual([]);
      expect(model.setMerged).not.toHaveBeenCalled();
    });

    it('should record a pull request merged on GitHub without merging it again', async function () {
      const pull: PullRequestRow = buildPullRequest();

      lists(pull);
      github.setPull(pull.repository, pull.number, { merged: true });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(github.requestsTo('PUT', pull.repository, pull.number, '/merge')).toEqual([]);
      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(pull.id);
    });

    it('should count as merged a pull request whose merge call failed but that is merged now', async function () {
      const pull: PullRequestRow = buildPullRequest();

      lists(pull);
      github.setPull(pull.repository, pull.number, {
        failMerge: { status: 405, message: 'Base branch was modified' },
        mergedAnyway: true,
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(pull.id);
      expect(model.setMergeError).not.toHaveBeenCalled();
    });

    it("should keep GitHub's error on a pull request that failed, and still merge the others", async function () {
      const failing: PullRequestRow = buildPullRequest({
        repository: 'grey-mother/forge',
        number: 7,
      });

      const merging: PullRequestRow = buildPullRequest({
        repository: 'grey-mother/agent',
        number: 3,
      });

      lists(failing, merging);
      github.setPull(failing.repository, failing.number, {
        failMerge: { status: 405, message: 'Required status check "ci" is expected.' },
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(model.setMergeError).toHaveBeenCalledExactlyOnceWith(
        failing.id,
        'Required status check "ci" is expected.',
      );

      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(merging.id);
      expect(logger.warn).toHaveBeenCalledWith(
        {
          ...log,
          repo: failing.repository,
          number: failing.number,
          error: 'Required status check "ci" is expected.',
        },
        'Failed to merge a pull request',
      );
    });

    it.each([
      {
        name: 'opened by a person',
        remote: { author: 'octocat' },
        error: 'not opened by the forge App',
      },
      { name: 'from a fork', remote: { headRepo: 'octocat/forge' }, error: 'from a fork' },
      { name: 'whose head repo was deleted', remote: { headRepo: null }, error: 'from a fork' },
    ])(
      'should refuse to merge a pull request $name and keep why',
      async function ({ remote, error }) {
        const pull: PullRequestRow = buildPullRequest({
          repository: 'grey-mother/forge',
          number: 7,
        });

        lists(pull);
        github.setPull(pull.repository, pull.number, remote);

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

        expect(github.requestsTo('PUT', pull.repository, pull.number, '/merge')).toEqual([]);
        expect(model.setMerged).not.toHaveBeenCalled();
        expect(model.setMergeError).toHaveBeenCalledExactlyOnceWith(pull.id, error);
      },
    );

    it("should merge a pull request of the App's bot and of the base repo, in any letters", async function () {
      const pull: PullRequestRow = buildPullRequest({ repository: 'grey-mother/forge', number: 7 });

      lists(pull);
      github.setPull(pull.repository, pull.number, {
        author: BOT_LOGIN.toUpperCase(),
        headRepo: 'Grey-Mother/Forge',
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(pull.id);
    });

    it('should retry only the pull requests a failed merge left unmerged, and clear their error', async function () {
      const merged: PullRequestRow = buildPullRequest({ number: 7, merged: Date.now() });
      const failed: PullRequestRow = buildPullRequest({ number: 8, merge_error: 'conflict' });

      lists(merged, failed);

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(github.requestsTo('PUT', merged.repository, 7, '/merge')).toEqual([]);
      expect(github.requestsTo('PUT', failed.repository, 8, '/merge')).toHaveLength(1);
      // NOTE: setMerged clears merge_error with merged
      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(failed.id);
    });
  });

  describe('When merging pull requests whose checks did not pass', function () {
    const green: PullRequestRow = buildPullRequest({ repository: 'grey-mother/agent', number: 3 });
    const red: PullRequestRow = buildPullRequest({ repository: 'grey-mother/forge', number: 7 });

    it.each<{ name: string; state: Partial<FakePullRequest>; status: string; error: string }>([
      {
        name: 'failed',
        state: {
          checks: { contexts: [checkRun('lint', 'FAILURE'), checkRun('test', 'FAILURE')] },
        },
        status: 'failed',
        error: 'failed checks: CI / lint, CI / test',
      },
      {
        name: 'have not finished',
        state: { checks: { contexts: [checkRun('lint', null)] } },
        status: 'pending',
        error: 'its checks have not finished',
      },
    ])('should merge none when the checks of one $name', async function ({ state, status, error }) {
      lists(green, red);
      github.setPull(red.repository, red.number, state);

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
      expect(model.setMerged).not.toHaveBeenCalled();
      expect(model.setChecks).toHaveBeenLastCalledWith(
        red.id,
        expect.objectContaining({ status }),
        error,
      );
    });

    it.each([
      { name: 'passed', checks_status: 'passed' as const },
      { name: 'were never read', checks_status: null },
    ])(
      'should merge none when one has no checks now though they $name: a commit may have been pushed since',
      async function ({ checks_status }) {
        lists(green, { ...red, checks_status });
        github.setPull(red.repository, red.number, { checks: { contexts: [] } });

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

        expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
        expect(model.setChecks).toHaveBeenLastCalledWith(
          red.id,
          expect.objectContaining({ status: 'none' }),
          'it has no checks',
        );
      },
    );

    it('should merge none when a commit was pushed to one since it was approved on GitHub', async function () {
      lists(
        { ...green, approved_sha: 'a'.repeat(40) },
        { ...red, checks_status: 'passed', approved_sha: 'b'.repeat(40) },
      );
      github.setPull(green.repository, green.number, { reviews: [review('APPROVED')] });
      github.setPull(red.repository, red.number, { checks: { contexts: [checkRun('lint')] } });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
      expect(model.setChecks).toHaveBeenLastCalledWith(
        red.id,
        expect.objectContaining({ status: 'passed' }),
        'commits were pushed after it was approved on GitHub',
      );
    });

    it('should not merge one approved on GitHub whose approval was dismissed', async function () {
      lists({ ...green, approved_sha: 'a'.repeat(40) });
      github.setPull(green.repository, green.number, { reviews: [review('DISMISSED')] });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
      expect(model.setChecks).toHaveBeenLastCalledWith(
        green.id,
        expect.objectContaining({ status: 'passed' }),
        'its approval on GitHub no longer stands',
      );
    });

    it.each<{ name: string; approved_sha: string | null; oid: string }>([
      { name: 'approved on GitHub', approved_sha: 'a'.repeat(40), oid: 'a'.repeat(40) },
      { name: 'with no gate', approved_sha: null, oid: 'a'.repeat(40) },
      { name: 'whose request is of an older commit', approved_sha: null, oid: 'b'.repeat(40) },
    ])(
      'should not merge one $name while a request for changes is open',
      async function ({ approved_sha, oid }) {
        lists({ ...green, approved_sha });
        github.setPull(green.repository, green.number, {
          reviews: [review('APPROVED'), review('CHANGES_REQUESTED', { commit: { oid } })],
        });

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

        expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
        expect(model.setChecks).toHaveBeenLastCalledWith(
          green.id,
          expect.objectContaining({ status: 'passed' }),
          'changes were requested on GitHub',
        );
      },
    );

    it('should merge none when one conflicts with its base branch, and save which', async function () {
      const clean: PullRequestRow = { ...red, checks_status: 'passed' };

      lists(clean, green);
      github.setPull(clean.repository, clean.number, { checks: { contexts: [checkRun('lint')] } });
      github.setPull(green.repository, green.number, { base: 'develop', mergeable: 'CONFLICTING' });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
      expect(model.setChecks.mock.calls).toEqual([
        [clean.id, expect.objectContaining({ status: 'passed' })],
        [
          green.id,
          expect.objectContaining({ status: 'passed' }),
          'it conflicts with its base branch develop',
        ],
      ]);
    });

    it('should name an open request for changes before a conflict', async function () {
      lists(green);
      github.setPull(green.repository, green.number, {
        mergeable: 'CONFLICTING',
        reviews: [review('CHANGES_REQUESTED')],
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(model.setChecks).toHaveBeenLastCalledWith(
        green.id,
        expect.objectContaining({ status: 'passed' }),
        'changes were requested on GitHub',
      );
    });

    it('should try the merge while GitHub does not know yet, and keep its answer', async function () {
      lists(green);
      github.setPull(green.repository, green.number, {
        mergeable: 'UNKNOWN',
        failMerge: { status: 405, message: 'Pull Request is not mergeable' },
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requestsTo('PUT', green.repository, green.number, '/merge')).toHaveLength(1);
      expect(model.setMergeError).toHaveBeenCalledExactlyOnceWith(
        green.id,
        'Pull Request is not mergeable',
      );
    });

    it('should merge past a request for changes that a person then approved over in forge', async function () {
      const decided: string = new Date(Date.now() + 5_000).toISOString();

      lists(green);
      model.listGates.mockImplementation(
        async (_ticketId: string, _kind: string, status: string) =>
          status === 'approved' ? [buildGate({ status, decided, decided_by: randomUUID() })] : [],
      );
      github.setPull(green.repository, green.number, { reviews: [review('CHANGES_REQUESTED')] });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);
    });

    it('should merge one whose approval on GitHub still stands', async function () {
      lists({ ...green, approved_sha: 'a'.repeat(40) });
      github.setPull(green.repository, green.number, { reviews: [review('APPROVED')] });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);
    });

    it('should merge one that had no checks before either', async function () {
      lists({ ...red, checks_status: 'none' });
      github.setPull(red.repository, red.number, { checks: { contexts: [] } });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);
    });

    it('should merge none when a person closed one', async function () {
      lists(green, red);
      github.setPull(red.repository, red.number, { state: 'closed' });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
      expect(model.setChecks).toHaveBeenLastCalledWith(
        red.id,
        expect.objectContaining({ state: 'CLOSED' }),
        'closed without being merged',
      );
    });

    it('should record one a person merged though another is red', async function () {
      lists(green, red);
      github.setPull(green.repository, green.number, { merged: true, state: 'closed' });
      github.setPull(red.repository, red.number, {
        checks: { contexts: [checkRun('lint', 'FAILURE')] },
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(green.id);
    });

    it('should merge none when the checks of one cannot be read, and keep why', async function () {
      lists(green, red);
      github.setPull(red.repository, red.number, { failRead: true });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requests.filter(({ method }) => method === 'PUT')).toEqual([]);
      expect(model.setMergeError).toHaveBeenCalledExactlyOnceWith(red.id, 'Server Error');
    });

    it('should record one a person merged on GitHub though its checks failed', async function () {
      lists(red);
      github.setPull(red.repository, red.number, {
        merged: true,
        checks: { contexts: [checkRun('lint', 'FAILURE')] },
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(model.setMerged).toHaveBeenCalledExactlyOnceWith(red.id);
    });
  });

  describe('When merging after an approval of only some', function () {
    const DECIDED: string = '2026-12-08T11:00:00.000Z';
    const LATER: string = '2026-12-08T11:30:00.000Z';

    let forge: PullRequestRow;
    let agent: PullRequestRow;
    let controller: PullRequestRow;
    let partial: Gate;

    // NOTE: the ticket whose merge is pending, as the model reads it
    function reads(overrides: Partial<Ticket>): void {
      model.getById.mockResolvedValue(
        buildTicket({ id: ticketId, station: 'review', ...overrides }),
      );
    }

    function mergesOf({ repository, number }: PullRequestRow): FakeRequest[] {
      const merges: FakeRequest[] = github.requestsTo('PUT', repository, number, '/merge');

      return merges;
    }

    beforeEach(function () {
      forge = buildPullRequest({ repository: 'grey-mother/forge', number: 7 });
      agent = buildPullRequest({ repository: 'grey-mother/agent', number: 3 });
      controller = buildPullRequest({ repository: 'grey-mother/forge-controller', number: 5 });
      partial = buildGate({
        kind: 'code_review',
        status: 'approved',
        decided: DECIDED,
        decided_by: randomUUID(),
        pull_requests: [
          { repository: forge.repository, number: forge.number },
          { repository: agent.repository, number: agent.number },
        ],
      });

      lists(forge, agent, controller);
      reads({ gates: [partial] });
    });

    it.each<{ name: string; conclusion: string | null }>([
      { name: 'failed', conclusion: 'FAILURE' },
      { name: 'are pending', conclusion: null },
    ])(
      'should merge the chosen ones, and read nothing of the other whose checks $name',
      async function ({ conclusion }) {
        github.setPull(controller.repository, controller.number, {
          checks: { contexts: [checkRun('lint', conclusion)] },
        });

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

        expect(model.setMerged.mock.calls).toEqual([[forge.id], [agent.id]]);
        expect(github.requestsTo('GET', controller.repository, controller.number)).toEqual([]);
        expect(mergesOf(controller)).toEqual([]);
        expect(model.setChecks.mock.calls.map(([id]) => id)).toEqual([forge.id, agent.id]);
      },
    );

    it('should merge nothing, and log it, when the ticket has none of the chosen ones left', async function () {
      lists(controller);

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(github.requests).toEqual([]);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { ...log, chosen: partial.pull_requests },
        'The ticket has no pull requests left to merge',
      );
    });

    it('should merge none when a chosen one is not ready, and save why on that one', async function () {
      github.setPull(agent.repository, agent.number, {
        checks: { contexts: [checkRun('lint', 'FAILURE')] },
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

      expect(model.setMerged).not.toHaveBeenCalled();
      expect(model.setChecks.mock.calls).toEqual([
        [forge.id, expect.objectContaining({ status: 'passed' })],
        [agent.id, expect.objectContaining({ status: 'failed' }), 'failed checks: CI / lint'],
      ]);
    });

    it.each<{ name: string; toTicket: () => Partial<Ticket> }>([
      { name: 'no gate', toTicket: () => ({ gates: [] }) },
      {
        name: 'a last gate that asked for changes',
        toTicket: () => ({
          gates: [partial, buildGate({ ...partial, status: 'changes_requested' })],
        }),
      },
      {
        name: 'a last gate of another kind',
        toTicket: () => ({ gates: [partial, buildGate({ ...partial, kind: 'budget' })] }),
      },
      {
        name: 'a run requested after the decision',
        toTicket: () => ({
          gates: [partial],
          runs: [buildRunSummary({ status: 'succeeded', created: LATER })],
        }),
      },
      {
        name: 'a run requested as the gate was decided',
        toTicket: () => ({
          gates: [partial],
          runs: [buildRunSummary({ status: 'succeeded', created: DECIDED })],
        }),
      },
      {
        name: 'an approval from before the choice was saved',
        toTicket: () => ({ gates: [{ ...partial, pull_requests: undefined }] }),
      },
    ])('should merge all with $name', async function ({ toTicket }) {
      reads(toTicket());

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

      expect(model.setMerged.mock.calls).toEqual([[forge.id], [agent.id], [controller.id]]);
    });

    it.each<{ name: string; toTicket: () => Partial<Ticket> }>([
      {
        name: 'waits at a new gate',
        toTicket: () => ({
          status: 'waiting',
          gates: [partial, buildGate({ kind: 'code_review' })],
        }),
      },
      {
        name: 'got its new gate after its row was read',
        toTicket: () => {
          const open: Gate = buildGate({ kind: 'code_review' });
          const { id, kind, created }: Gate = open;

          return { gate: { id, kind, created }, gates: [partial, open] };
        },
      },
      { name: 'was sent back to build', toTicket: () => ({ station: 'build' }) },
    ])(
      'should merge nothing when another merge ended first and the ticket $name',
      async function ({ toTicket }) {
        reads(toTicket());

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

        expect(github.requests).toEqual([]);
        expect(model.setMerged).not.toHaveBeenCalled();
      },
    );

    it('should merge nothing from the sweep when the first merge ended after the sweep claimed the ticket', async function () {
      const cutoff: number = Date.now();
      const open: Gate = buildGate({ kind: 'code_review' });
      const modified: string = new Date(Date.now() - 60_000).toISOString();
      const claimed: PipelineTicket = buildPipelineTicket({
        id: ticketId,
        station: 'review',
        modified,
      });

      model.transaction.mockImplementation((work) => work(model));
      model.listMergePending.mockResolvedValue([ticketId]);
      model.getByIdForUpdate.mockResolvedValue(claimed);
      // NOTE: the claim saw a merge pending; the first merge ends right after it, before the choice is read
      model.touch.mockImplementation(async () => {
        const merged: number = Date.now();
        const { id, kind, created }: Gate = open;
        const gate: OpenGate = { id, kind, created };

        lists({ ...forge, merged }, { ...agent, merged }, controller);
        reads({ status: 'waiting', gate, gates: [partial, open] });
        model.getByIdForUpdate.mockResolvedValue({ ...claimed, status: 'waiting', gate });
      });

      await pullRequests.sweep(cutoff);

      expect(model.touch).toHaveBeenCalledExactlyOnceWith(ticketId);
      expect(model.getById).toHaveBeenCalledExactlyOnceWith(ticketId);
      expect(github.requests).toEqual([]);
      expect(model.setMerged).not.toHaveBeenCalled();
      expect(model.updateState).not.toHaveBeenCalled();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it.each<{ name: string; toApproval: () => Partial<Gate>; merges: boolean }>([
      {
        name: 'not merge one whose changes were requested before an approval of the others',
        toApproval: () => ({}),
        merges: false,
      },
      {
        name: 'merge one whose changes were requested before an approval of it',
        toApproval: () => ({
          pull_requests: [{ repository: controller.repository, number: controller.number }],
        }),
        merges: true,
      },
      {
        name: 'merge one whose changes were requested before an approval that names none',
        toApproval: () => ({ pull_requests: undefined }),
        merges: true,
      },
    ])('should $name', async function ({ toApproval, merges }) {
      const approved: Gate = { ...partial, ...toApproval() };

      lists(controller);
      reads({ gates: [] });
      model.listGates.mockImplementation(
        async (_ticketId: string, _kind: string, status: string) =>
          status === 'approved' ? [approved] : [],
      );

      github.setPull(controller.repository, controller.number, {
        reviews: [review('CHANGES_REQUESTED', { submittedAt: '2026-12-08T10:00:00.000Z' })],
      });

      await expect(pullRequests.merge(log, ticketId)).resolves.toBe(merges);

      expect(mergesOf(controller)).toHaveLength(merges ? 1 : 0);
    });
  });

  // NOTE: each organization's App is installed on that organization alone, and has a bot of its own
  describe('When forge works with several organizations', function () {
    // NOTE: the ids of the Apps that made the requests so far, each once
    function appsUsed(): string[] {
      const ids: string[] = github.requests.map((request) => github.appOf(request));
      const used: string[] = [...new Set(ids)];

      return used;
    }

    const organizations: { organization: string; app: string }[] = [
      { organization: 'grey-mother', app: '1234' },
      { organization: 'second-org', app: '5678' },
    ];

    it.each(organizations)(
      'should read the checks of a pull request of $organization and merge it as its own App alone',
      async function ({ organization, app }) {
        const pull: PullRequestRow = buildPullRequest({ repository: `${organization}/forge` });

        lists(pull);

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(true);

        expect(github.getPullState(pull.repository, pull.number).merged).toBe(true);
        expect(appsUsed()).toEqual([app]);
      },
    );

    it.each(organizations)(
      'should mark a draft of $organization ready as its own App alone, and not merge it yet',
      async function ({ organization, app }) {
        const pull: PullRequestRow = buildPullRequest({ repository: `${organization}/forge` });

        lists(pull);
        github.setPull(pull.repository, pull.number, { draft: true });

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

        expect(github.getPullState(pull.repository, pull.number)).toMatchObject({
          draft: false,
          merged: false,
        });
        expect(appsUsed()).toEqual([app]);
      },
    );

    it.each(organizations)(
      'should read again a pull request of $organization whose merge failed as its own App alone',
      async function ({ organization, app }) {
        const pull: PullRequestRow = buildPullRequest({ repository: `${organization}/forge` });

        lists(pull);
        github.setPull(pull.repository, pull.number, {
          failMerge: { status: 405, message: 'Base branch was modified' },
        });

        await expect(pullRequests.merge(log, ticketId)).resolves.toBe(false);

        // NOTE: for its checks, for the merge, and again after the merge failed
        expect(github.requestsTo('GET', pull.repository, pull.number)).toHaveLength(3);
        expect(appsUsed()).toEqual([app]);
      },
    );

    it.each(organizations)(
      'should close a pull request of $organization as its own App alone',
      async function ({ organization, app }) {
        const pull: PullRequestRow = buildPullRequest({ repository: `${organization}/forge` });

        lists(pull);

        await pullRequests.close(log, ticketId);

        expect(github.getPullState(pull.repository, pull.number).state).toBe('closed');
        expect(appsUsed()).toEqual([app]);
      },
    );
  });

  describe('When closing', function () {
    it('should close every unmerged pull request', async function () {
      const open: PullRequestRow = buildPullRequest({ number: 7 });
      const merged: PullRequestRow = buildPullRequest({ number: 8, merged: Date.now() });

      lists(open, merged);

      await pullRequests.close(log, ticketId);

      expect(github.requestsTo('PATCH', open.repository, 7)).toEqual([
        expect.objectContaining({ body: { state: 'closed' } }),
      ]);

      expect(github.requestsTo('PATCH', merged.repository, 8)).toEqual([]);
    });

    it.each([
      { name: 'a person opened', remote: { author: 'octocat' } },
      { name: 'from a fork', remote: { headRepo: 'octocat/forge' } },
    ])('should leave open a pull request $name', async function ({ remote }) {
      const pull: PullRequestRow = buildPullRequest({ number: 7 });

      lists(pull);
      github.setPull(pull.repository, pull.number, remote);

      await pullRequests.close(log, ticketId);

      const updates: FakeRequest[] = github.requestsTo('PATCH', pull.repository, 7);

      expect(updates).toEqual([]);
    });

    it('should log a pull request that fails to close, and close the others', async function () {
      const failing: PullRequestRow = buildPullRequest({ number: 7 });
      const closing: PullRequestRow = buildPullRequest({ number: 8 });

      lists(failing, closing);
      github.setPull(failing.repository, failing.number, { failClose: true });

      await expect(pullRequests.close(log, ticketId)).resolves.toBeUndefined();

      expect(github.getPullState(closing.repository, closing.number).state).toBe('closed');
      expect(logger.warn).toHaveBeenCalledWith(
        {
          ...log,
          repo: failing.repository,
          number: 7,
          url: failing.url,
          error: 'Server Error',
        },
        'Failed to close a pull request',
      );
    });
  });
});
