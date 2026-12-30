import { RunInstructions, Checks, Ticket } from '../../src/servers/tickets/tickets.types';
import { RunResource, RunSummary } from '../../src/servers/tickets/tickets.types';
import { Pipeline } from '../../src/servers/pipeline/pipeline.types';
import HttpStatusCodes from 'http-status-codes';
import * as Steps from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import { AxiosResponse } from 'axios';
import githubFake, { checkRun, review } from '../utils/github';
import API from '../utils/api';
import DB from '../utils/db';
import { vi } from 'vitest';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await githubFake.stop();
  await tearDown();
});

describe('Waiting for the checks of a build', function () {
  const lint: Checks = {
    status: 'failed',
    failed: [{ name: 'CI / lint', url: 'https://github.com/checks/lint' }],
  };

  const WAIT = { timeout: 10_000, interval: 200 } as const;

  let pull: Steps.PullRequestRef;

  function red(): void {
    githubFake.setPull(pull.repository, pull.number, {
      checks: { contexts: [checkRun('lint', 'FAILURE')] },
    });
  }

  function green(): void {
    githubFake.setPull(pull.repository, pull.number, { checks: { contexts: [checkRun('lint')] } });
  }

  function stationsOf({ runs }: Ticket): string[] {
    return runs.map(({ station }) => station);
  }

  // NOTE: the ticket once a sweep saw its pull requests merged
  async function finished(id: string): Promise<Ticket> {
    const done: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Steps.getTicket(id);

      expect(Steps.stateOf(read)).toEqual({ status: 'done', station: 'deploy' });

      return read;
    }, WAIT);

    return done;
  }

  beforeEach(function () {
    pull = Steps.newPullRequest();
  });

  it('should fix a red pull request, then review the green one and merge it once approved', async function () {
    const created: Ticket = await Steps.createTicket('R1');
    const planned: Ticket = await Steps.succeed(created, 'plan');

    red();

    const fixing: Ticket = await Steps.succeed(planned, 'code', Steps.codeResultOf([pull]));
    const { data: instructions }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
      fixing.id,
      fixing.runs[2].id,
    );
    const { task }: RunInstructions = await Steps.getInstructions('build', fixing);

    expect(stationsOf(fixing)).toEqual(['plan', 'build', 'build']);
    expect(fixing.pull_requests[0].checks).toEqual(lint);
    expect(instructions.task.startsWith(task)).toBe(true);
    expect(instructions.task).toContain(
      `## Failed checks\n- ${pull.repository.toLowerCase()}#${pull.number}: CI / lint (https://github.com/checks/lint)`,
    );

    green();

    const reviewing: Ticket = await Steps.succeed(fixing, 'code', Steps.codeResultOf([pull]));

    expect(stationsOf(reviewing)).toEqual(['plan', 'build', 'build', 'review']);
    expect(reviewing.pull_requests[0].checks).toEqual({ status: 'passed', failed: [] });

    const waiting: Ticket = await Steps.succeed(reviewing, 'review', Steps.reviewResultOf([pull]));

    // NOTE: a check that turned red since the review stops the merge, and the ticket says which
    red();
    await API.decideGate(Steps.openGateOf(waiting).id, { status: 'approved' }, Steps.headers());

    const refused: Ticket = await Steps.getTicket(waiting.id);

    expect(Steps.stateOf(refused)).toMatchObject({
      status: 'waiting',
      gate: { kind: 'code_review' },
    });
    expect(refused.pull_requests[0]).toMatchObject({
      merge_error: 'failed checks: CI / lint',
      checks: lint,
    });
    expect(githubFake.mergesOf(pull)).toEqual([]);

    green();
    await API.decideGate(Steps.openGateOf(refused).id, { status: 'approved' }, Steps.headers());

    const done: Ticket = await Steps.getTicket(waiting.id);

    expect(Steps.stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
    expect(githubFake.mergesOf(pull)).toEqual([expect.objectContaining({ sha: 'a'.repeat(40) })]);
  });

  describe('and the build saved screenshots', function () {
    const comment: string = '### Board, desktop\nToo wide\n\n### Anything else\nUse the grey';

    async function taskOf({ id, runs }: Ticket): Promise<string> {
      const { id: runId }: Ticket['runs'][number] = runs[runs.length - 1];
      const { data }: AxiosResponse<RunInstructions> = await API.getRunInstructions(id, runId);
      const { task }: RunInstructions = data;

      return task;
    }

    it('should wait at ui_check, build again with the comment, wait again, and review once approved', async function () {
      const waiting: Ticket = await Steps.atUiCheck([pull]);

      expect(stationsOf(waiting)).toEqual(['plan', 'build']);
      expect(Steps.stateOf(waiting)).toMatchObject({
        status: 'waiting',
        station: 'build',
        gate: { kind: 'ui_check' },
      });

      await API.decideGate(
        Steps.openGateOf(waiting).id,
        { status: 'changes_requested', comment },
        Steps.headers(),
      );

      const fixing: Ticket = await Steps.getTicket(waiting.id);
      const fixTask: string = await taskOf(fixing);

      expect(stationsOf(fixing)).toEqual(['plan', 'build', 'build']);
      expect(fixTask).toContain(
        '## Changes requested at Check the UI\n' +
          '- ### Board, desktop\n  Too wide\n  \n  ### Anything else\n  Use the grey (',
      );

      const result: Record<string, unknown> = await Steps.shownCodeResultOf([pull]);
      const again: Ticket = await Steps.succeed(fixing, 'code', result);

      expect(Steps.stateOf(again)).toMatchObject({ status: 'waiting', gate: { kind: 'ui_check' } });
      expect(Steps.openGateOf(again).id).not.toBe(Steps.openGateOf(waiting).id);
      expect(again.gates.map(({ status }) => status)).toEqual(['changes_requested', 'open']);

      await API.decideGate(Steps.openGateOf(again).id, { status: 'approved' }, Steps.headers());

      const reviewing: Ticket = await Steps.getTicket(waiting.id);
      const reviewTask: string = await taskOf(reviewing);

      expect(stationsOf(reviewing)).toEqual(['plan', 'build', 'build', 'review']);
      expect(reviewing.pull_requests).toHaveLength(1);
      expect(reviewTask).not.toContain('Too wide');
    });

    it('should wait at ui_check again after a fix run with no new screenshots', async function () {
      const waiting: Ticket = await Steps.atUiCheck([pull]);

      await API.decideGate(
        Steps.openGateOf(waiting).id,
        { status: 'changes_requested', comment },
        Steps.headers(),
      );

      const fixing: Ticket = await Steps.getTicket(waiting.id);
      const again: Ticket = await Steps.succeed(fixing, 'code', Steps.codeResultOf([pull]));

      expect(Steps.stateOf(again)).toMatchObject({ status: 'waiting', gate: { kind: 'ui_check' } });
      expect(again.artifacts).toHaveLength(waiting.artifacts.length);
    });

    it('should open one gate for a build report sent twice', async function () {
      const created: Ticket = await Steps.createTicket('R1');
      const planned: Ticket = await Steps.succeed(created, 'plan');
      const result: Record<string, unknown> = await Steps.shownCodeResultOf([pull]);
      const waiting: Ticket = await Steps.succeed(planned, 'code', result);

      expect(Steps.stateOf(waiting)).toMatchObject({
        status: 'waiting',
        gate: { kind: 'ui_check' },
      });

      const { id: runId }: RunSummary = waiting.runs[1];
      const { data: run }: AxiosResponse<RunResource> = await API.getRun(waiting.id, runId);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        waiting.id,
        runId,
        { status: 'succeeded', result },
      );

      expect(run).toMatchObject({ id: runId, station: 'build', status: 'succeeded' });
      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: run });

      // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep would have opened a second one
      await new Promise((resolve) => setTimeout(resolve, 2_500));

      const after: Ticket = await Steps.getTicket(waiting.id);

      expect(after.gates).toEqual(waiting.gates);
      expect(stationsOf(after)).toEqual(['plan', 'build']);
    });

    it('should review an R0 ticket at once', async function () {
      const planned: Ticket = await Steps.atBuild();
      const result: Record<string, unknown> = await Steps.shownCodeResultOf([pull]);
      const built: Ticket = await Steps.succeed(planned, 'code', result);

      expect(stationsOf(built)).toEqual(['plan', 'build', 'review']);
      expect(built.gates).toEqual([]);
    });

    it('should review a ticket stamped before the gate existed at once', async function () {
      const created: Ticket = await Steps.createTicket('R1');
      const loaded: Pipeline = await Steps.getPipeline();

      // NOTE: straight to Postgres: no API changes the copy a ticket was stamped with
      await DB.setTicketPipeline(created.id, {
        ...loaded,
        risks: { ...loaded.risks, R1: { gates: ['code_review'] } },
      });

      const planned: Ticket = await Steps.succeed(created, 'plan');
      const result: Record<string, unknown> = await Steps.shownCodeResultOf([pull]);
      const built: Ticket = await Steps.succeed(planned, 'code', result);

      expect(stationsOf(built)).toEqual(['plan', 'build', 'review']);
      expect(built.gates).toEqual([]);
    });
  });

  it('should mark a draft ready before it trusts its checks, as a repo may skip some on drafts', async function () {
    githubFake.setPull(pull.repository, pull.number, {
      draft: true,
      checks: { contexts: [checkRun('title'), checkRun('lint', 'SKIPPED')] },
      readyChecks: { contexts: [checkRun('title'), checkRun('lint', 'FAILURE')] },
    });

    const fixing: Ticket = await Steps.succeed(
      await Steps.atBuild(),
      'code',
      Steps.codeResultOf([pull]),
    );

    expect(githubFake.getPullState(pull.repository, pull.number).draft).toBe(false);
    expect(stationsOf(fixing)).toEqual(['plan', 'build', 'build']);
    expect(fixing.pull_requests[0].checks).toEqual(lint);
  });

  it('should open code_review on R0 after two fix runs that left it red', async function () {
    red();

    const built: Ticket = await Steps.succeed(
      await Steps.atBuild(),
      'code',
      Steps.codeResultOf([pull]),
    );
    const again: Ticket = await Steps.succeed(built, 'code', Steps.codeResultOf([pull]));
    const waiting: Ticket = await Steps.succeed(again, 'code', Steps.codeResultOf([pull]));

    expect(stationsOf(waiting)).toEqual(['plan', 'build', 'build', 'build']);
    expect(Steps.stateOf(waiting)).toMatchObject({
      status: 'waiting',
      station: 'review',
      gate: { kind: 'code_review' },
    });
  });

  it('should open code_review on R0 when the pull request has no checks', async function () {
    githubFake.setPull(pull.repository, pull.number, { checks: { contexts: [] } });

    const reviewing: Ticket = await Steps.succeed(
      await Steps.atBuild(),
      'code',
      Steps.codeResultOf([pull]),
    );
    const waiting: Ticket = await Steps.succeed(reviewing, 'review', Steps.reviewResultOf([pull]));

    expect(waiting.pull_requests[0].checks).toEqual({ status: 'none', failed: [] });
    expect(Steps.stateOf(waiting)).toMatchObject({
      status: 'waiting',
      gate: { kind: 'code_review' },
    });
    expect(githubFake.mergesOf(pull)).toEqual([]);

    await API.decideGate(Steps.openGateOf(waiting).id, { status: 'approved' }, Steps.headers());

    expect(Steps.stateOf(await Steps.getTicket(waiting.id))).toEqual({
      status: 'done',
      station: 'deploy',
    });
    expect(githubFake.mergesOf(pull)).toHaveLength(1);
  });

  it('should show pending, with no open run, while the checks run', async function () {
    githubFake.setPull(pull.repository, pull.number, {
      checks: { contexts: [checkRun('lint', null)] },
    });

    const ticket: Ticket = await Steps.atBuild();

    await API.reportRun(ticket.id, ticket.runs[1].id, {
      status: 'succeeded',
      result: Steps.codeResultOf([pull]),
    });
    // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read them
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    const waiting: Ticket = await Steps.getTicket(ticket.id);

    expect(Steps.waitsForChecks(waiting)).toBe(true);
    expect(waiting.pull_requests[0].checks).toEqual({ status: 'pending', failed: [] });
  });

  it('should finish a ticket merged by hand while its checks run, with no hook', async function () {
    githubFake.setPull(pull.repository, pull.number, {
      checks: { contexts: [checkRun('lint', null)] },
    });

    const ticket: Ticket = await Steps.atBuild();

    await API.reportRun(ticket.id, ticket.runs[1].id, {
      status: 'succeeded',
      result: Steps.codeResultOf([pull]),
    });

    githubFake.setPull(pull.repository, pull.number, { merged: true, state: 'closed' });

    const done: Ticket = await finished(ticket.id);

    expect(stationsOf(done)).toEqual(['plan', 'build']);
    expect(githubFake.mergesOf(pull)).toEqual([]);
  });

  it('should open code_review for a pull request that merged before its build, with no hook', async function () {
    githubFake.setPull(pull.repository, pull.number, {
      merged: true,
      mergedAt: '2020-01-01T00:00:00Z',
      state: 'closed',
    });

    const waiting: Ticket = await Steps.succeed(
      await Steps.atBuild(),
      'code',
      Steps.codeResultOf([pull]),
    );

    expect(Steps.stateOf(waiting)).toMatchObject({
      status: 'waiting',
      gate: { kind: 'code_review' },
    });
  });

  it('should finish a ticket at code_review once both pull requests are merged by hand, with no hook', async function () {
    const other: Steps.PullRequestRef = Steps.newPullRequest('Grey-Mother/agent');
    const waiting: Ticket = await Steps.atCodeReview([pull, other]);
    const merged = { merged: true, mergedBy: 'octocat', state: 'closed' as const };

    githubFake.setPull(pull.repository, pull.number, merged);

    await vi.waitFor(async () => {
      const { pull_requests }: Ticket = await Steps.getTicket(waiting.id);

      expect(pull_requests.filter((shown) => shown.merged)).toHaveLength(1);
    }, WAIT);
    expect(Steps.stateOf(await Steps.getTicket(waiting.id))).toMatchObject({ status: 'waiting' });

    githubFake.setPull(other.repository, other.number, merged);

    await finished(waiting.id);

    const { data: gate }: AxiosResponse<unknown> = await API.getGateById(
      Steps.openGateOf(waiting).id,
      Steps.headers(),
    );

    expect(gate).toMatchObject({ status: 'approved', decided_by: 'github:octocat' });
    expect(githubFake.mergesOf(pull)).toEqual([]);
  });

  it('should merge a ticket at code_review once its pull request is approved on GitHub', async function () {
    const waiting: Ticket = await Steps.atCodeReview([pull]);

    githubFake.setPull(pull.repository, pull.number, { reviews: [review('APPROVED')] });

    await finished(waiting.id);

    const { data: gate }: AxiosResponse<unknown> = await API.getGateById(
      Steps.openGateOf(waiting).id,
      Steps.headers(),
    );

    expect(gate).toMatchObject({ status: 'approved', decided_by: 'github:octocat' });
    expect(githubFake.mergesOf(pull)).toEqual([expect.objectContaining({ sha: 'a'.repeat(40) })]);
  });

  it('should give the fix run what a review on GitHub asked for', async function () {
    const waiting: Ticket = await Steps.atCodeReview([pull]);
    const comments = {
      totalCount: 1,
      nodes: [{ path: 'src/app.ts', line: 7, body: 'Rename this' }],
    };

    githubFake.setPull(pull.repository, pull.number, {
      reviews: [review('CHANGES_REQUESTED', { body: 'Not yet', comments })],
    });

    const fixing: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Steps.getTicket(waiting.id);

      expect(stationsOf(read)).toEqual(['plan', 'build', 'review', 'build']);

      return read;
    }, WAIT);
    const { data: instructions }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
      fixing.id,
      fixing.runs[3].id,
    );

    expect(instructions.task).toContain('Not yet');
    expect(instructions.task).toContain('src/app.ts:7: Rename this');
    expect(githubFake.mergesOf(pull)).toEqual([]);
  });

  it('should give the fix run changes requested before the gate opened, though a commit was pushed and approved since', async function () {
    const built: Ticket = await Steps.succeed(
      await Steps.atBuild(),
      'code',
      Steps.codeResultOf([pull]),
    );
    const old = { oid: 'b'.repeat(40) };
    const hubot = { __typename: 'User', login: 'hubot' };

    githubFake.setPull(pull.repository, pull.number, {
      earlier: [review('CHANGES_REQUESTED', { body: 'Five things', commit: old, author: hubot })],
      reviews: [
        review('CHANGES_REQUESTED', { body: 'Also the endpoint', commit: old, author: hubot }),
        review('APPROVED'),
      ],
    });

    // NOTE: R0, so forge would merge here with no gate
    await Steps.succeed(built, 'review', Steps.reviewResultOf([pull]));

    const fixing: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Steps.getTicket(built.id);

      expect(stationsOf(read)).toEqual(['plan', 'build', 'review', 'build']);

      return read;
    }, WAIT);

    const { data: instructions }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
      fixing.id,
      fixing.runs[3].id,
    );

    expect(instructions.task).toContain('Five things');
    expect(instructions.task).toContain('Also the endpoint');
    expect(githubFake.mergesOf(pull)).toEqual([]);
  });

  it('should leave the gate to a person when the pull request was closed after changes were requested', async function () {
    const waiting: Ticket = await Steps.atCodeReview([pull]);

    githubFake.setPull(pull.repository, pull.number, {
      reviews: [review('CHANGES_REQUESTED', { body: 'Dropping this' })],
      state: 'closed',
    });

    // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read the request
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    expect(Steps.openGateOf(await Steps.getTicket(waiting.id)).id).toBe(
      Steps.openGateOf(waiting).id,
    );
  });

  it('should wait for the checks before it takes an approval on GitHub', async function () {
    const waiting: Ticket = await Steps.atCodeReview([pull]);

    githubFake.setPull(pull.repository, pull.number, {
      reviews: [review('APPROVED')],
      checks: { contexts: [checkRun('lint', null)] },
    });

    // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read the approval
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    expect(Steps.openGateOf(await Steps.getTicket(waiting.id)).id).toBe(
      Steps.openGateOf(waiting).id,
    );

    green();
    await finished(waiting.id);

    expect(githubFake.mergesOf(pull)).toHaveLength(1);
  });

  it('should merge once per approval: a merge that fails waits for a new review', async function () {
    const waiting: Ticket = await Steps.atCodeReview([pull]);
    const release: () => void = githubFake.holdMerges();

    githubFake.setPull(pull.repository, pull.number, {
      reviews: [review('APPROVED')],
      failMerge: { status: 405, message: 'A second approval is required' },
    });

    // NOTE: so the new gate opens over two seconds after the approval, as close as forge tells GitHub's times apart
    await vi.waitFor(() => expect(githubFake.mergesOf(pull)).toHaveLength(1), WAIT);
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    release();

    const again: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Steps.getTicket(waiting.id);

      expect(Steps.openGateOf(read).id).not.toBe(Steps.openGateOf(waiting).id);

      return read;
    }, WAIT);

    // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read the old approval again
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    expect(Steps.openGateOf(await Steps.getTicket(waiting.id)).id).toBe(Steps.openGateOf(again).id);
    expect(githubFake.mergesOf(pull)).toHaveLength(1);
    // NOTE: through the database: no API shows the approved commit
    expect(await DB.getPullRequest(pull)).toMatchObject({ approved_sha: 'a'.repeat(40) });

    githubFake.setPull(pull.repository, pull.number, { reviews: [review('CHANGES_REQUESTED')] });

    const fixing: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Steps.getTicket(waiting.id);

      expect(stationsOf(read)).toEqual(['plan', 'build', 'review', 'build']);

      return read;
    }, WAIT);

    await Steps.succeed(fixing, 'code', Steps.codeResultOf([pull]));

    expect(await DB.getPullRequest(pull)).toMatchObject({ approved_sha: null });
  });
});
