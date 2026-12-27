import { codeResultOf, getInstructions, getTicket, succeed, stateOf } from '../utils/pipeline';
import { PullRequestRef, newPullRequest, reviewResultOf, atBuild } from '../utils/pipeline';
import { headers, openGateOf, waitsForChecks, createTicket } from '../utils/pipeline';
import { RunInstructions, Checks, Ticket } from '../../src/servers/tickets/tickets.types';
import { tearDown } from '../utils/teardown';
import { AxiosResponse } from 'axios';
import githubFake, { checkRun } from '../utils/github';
import API from '../utils/api';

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

  let pull: PullRequestRef;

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

  beforeEach(function () {
    pull = newPullRequest();
  });

  it('should fix a red pull request, then review the green one and merge it once approved', async function () {
    const created: Ticket = await createTicket('R1');
    const planned: Ticket = await succeed(created, 'plan');

    red();

    const fixing: Ticket = await succeed(planned, 'code', codeResultOf([pull]));
    const { data: instructions }: AxiosResponse<RunInstructions> = await API.getRunInstructions(
      fixing.id,
      fixing.runs[2].id,
    );
    const { task }: RunInstructions = await getInstructions('build', fixing);

    expect(stationsOf(fixing)).toEqual(['plan', 'build', 'build']);
    expect(fixing.pull_requests[0].checks).toEqual(lint);
    expect(instructions.task.startsWith(task)).toBe(true);
    expect(instructions.task).toContain(
      `## Failed checks\n- ${pull.repository.toLowerCase()}#${pull.number}: CI / lint (https://github.com/checks/lint)`,
    );

    green();

    const reviewing: Ticket = await succeed(fixing, 'code', codeResultOf([pull]));

    expect(stationsOf(reviewing)).toEqual(['plan', 'build', 'build', 'review']);
    expect(reviewing.pull_requests[0].checks).toEqual({ status: 'passed', failed: [] });

    const waiting: Ticket = await succeed(reviewing, 'review', reviewResultOf([pull]));

    // NOTE: a check that turned red since the review stops the merge, and the ticket says which
    red();
    await API.decideGate(openGateOf(waiting).id, { status: 'approved' }, headers());

    const refused: Ticket = await getTicket(waiting.id);

    expect(stateOf(refused)).toMatchObject({ status: 'waiting', gate: { kind: 'code_review' } });
    expect(refused.pull_requests[0]).toMatchObject({
      merge_error: 'failed checks: CI / lint',
      checks: lint,
    });
    expect(githubFake.mergesOf(pull)).toEqual([]);

    green();
    await API.decideGate(openGateOf(refused).id, { status: 'approved' }, headers());

    const done: Ticket = await getTicket(waiting.id);

    expect(stateOf(done)).toEqual({ status: 'done', station: 'deploy' });
    expect(githubFake.mergesOf(pull)).toEqual([expect.objectContaining({ sha: 'a'.repeat(40) })]);
  });

  it('should mark a draft ready before it trusts its checks, as a repo may skip some on drafts', async function () {
    githubFake.setPull(pull.repository, pull.number, {
      draft: true,
      checks: { contexts: [checkRun('title'), checkRun('lint', 'SKIPPED')] },
      readyChecks: { contexts: [checkRun('title'), checkRun('lint', 'FAILURE')] },
    });

    const fixing: Ticket = await succeed(await atBuild(), 'code', codeResultOf([pull]));

    expect(githubFake.getPullState(pull.repository, pull.number).draft).toBe(false);
    expect(stationsOf(fixing)).toEqual(['plan', 'build', 'build']);
    expect(fixing.pull_requests[0].checks).toEqual(lint);
  });

  it('should open code_review on R0 after two fix runs that left it red', async function () {
    red();

    const built: Ticket = await succeed(await atBuild(), 'code', codeResultOf([pull]));
    const again: Ticket = await succeed(built, 'code', codeResultOf([pull]));
    const waiting: Ticket = await succeed(again, 'code', codeResultOf([pull]));

    expect(stationsOf(waiting)).toEqual(['plan', 'build', 'build', 'build']);
    expect(stateOf(waiting)).toMatchObject({
      status: 'waiting',
      station: 'review',
      gate: { kind: 'code_review' },
    });
  });

  it('should open code_review on R0 when the pull request has no checks', async function () {
    githubFake.setPull(pull.repository, pull.number, { checks: { contexts: [] } });

    const reviewing: Ticket = await succeed(await atBuild(), 'code', codeResultOf([pull]));
    const waiting: Ticket = await succeed(reviewing, 'review', reviewResultOf([pull]));

    expect(waiting.pull_requests[0].checks).toEqual({ status: 'none', failed: [] });
    expect(stateOf(waiting)).toMatchObject({ status: 'waiting', gate: { kind: 'code_review' } });
    expect(githubFake.mergesOf(pull)).toEqual([]);

    await API.decideGate(openGateOf(waiting).id, { status: 'approved' }, headers());

    expect(stateOf(await getTicket(waiting.id))).toEqual({ status: 'done', station: 'deploy' });
    expect(githubFake.mergesOf(pull)).toHaveLength(1);
  });

  it('should show pending, with no open run, while the checks run', async function () {
    githubFake.setPull(pull.repository, pull.number, {
      checks: { contexts: [checkRun('lint', null)] },
    });

    const ticket: Ticket = await atBuild();

    await API.reportRun(ticket.id, ticket.runs[1].id, {
      status: 'succeeded',
      result: codeResultOf([pull]),
    });
    // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read them
    await new Promise((resolve) => setTimeout(resolve, 2_500));

    const waiting: Ticket = await getTicket(ticket.id);

    expect(waitsForChecks(waiting)).toBe(true);
    expect(waiting.pull_requests[0].checks).toEqual({ status: 'pending', failed: [] });
  });
});
