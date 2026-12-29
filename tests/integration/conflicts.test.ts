import { codeResultOf, reviewResultOf, atCodeReview, createTicket } from '../utils/pipeline';
import { RunInstructions, RunSummary, Ticket } from '../../src/servers/tickets/tickets.types';
import { openGateOf, getTicket, inReview, succeed, stateOf } from '../utils/pipeline';
import { succeedOverCap, PullRequestRef, newPullRequest } from '../utils/pipeline';
import { headers, fail } from '../utils/pipeline';
import githubFake, { review } from '../utils/github';
import { tearDown } from '../utils/teardown';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import { vi } from 'vitest';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('A pull request that conflicts with its base branch at code_review', function () {
  const WAIT = { timeout: 10_000, interval: 200 } as const;
  // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read GitHub
  const SWEPT: number = 2_500;
  const FIXED_SHA: string = 'c'.repeat(40);
  const CONFLICT: string = 'it conflicts with its base branch main';

  let pull: PullRequestRef;
  let other: PullRequestRef;

  function stationsOf({ runs }: Ticket): string[] {
    const stations: string[] = runs.map(({ station }) => station);

    return stations;
  }

  function keyOf({ repository, number }: PullRequestRef): string {
    const key: string = `${repository.toLowerCase()}#${number}`;

    return key;
  }

  function sectionOf(conflicting: PullRequestRef): string {
    const section: string = `## Merge conflicts\n- ${keyOf(conflicting)}: conflicts with its base branch main\n\n`;

    return section;
  }

  function conflict({ repository, number }: PullRequestRef): void {
    githubFake.setPull(repository, number, { mergeable: 'CONFLICTING' });
  }

  // NOTE: as if the fix run pushed the merge of the base branch
  function push({ repository, number }: PullRequestRef): void {
    githubFake.setPull(repository, number, {
      mergeable: 'MERGEABLE',
      sha: FIXED_SHA,
      failMerge: undefined,
    });
  }

  // NOTE: the ticket once a sweep moved it to these stations
  async function reaches(id: string, stations: string[]): Promise<Ticket> {
    const moved: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await getTicket(id);

      expect(stationsOf(read)).toEqual(stations);

      return read;
    }, WAIT);

    return moved;
  }

  async function sweep(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, SWEPT));
  }

  // NOTE: the task of the ticket's last run
  async function taskOf({ id, runs }: Ticket): Promise<string> {
    const last: RunSummary = runs[runs.length - 1];
    const { data }: AxiosResponse<RunInstructions> = await API.getRunInstructions(id, last.id);
    const { task }: RunInstructions = data;

    return task;
  }

  async function gateById(id: string): Promise<unknown> {
    const { data }: AxiosResponse<unknown> = await API.getGateById(id, headers());

    return data;
  }

  // NOTE: the ticket after its fix run pushed and the review approved it
  async function fix(fixing: Ticket, pulls: PullRequestRef[]): Promise<Ticket> {
    pulls.forEach(push);

    const reviewing: Ticket = await succeed(fixing, 'code', codeResultOf(pulls));
    const waiting: Ticket = await succeed(reviewing, 'review', reviewResultOf(pulls));

    return waiting;
  }

  beforeEach(function () {
    pull = newPullRequest();
    other = newPullRequest('Grey-Mother/agent');
  });

  it('should fix it in a build run, then wait at a new gate where the older approval merges nothing', async function () {
    const waiting: Ticket = await atCodeReview([pull, other]);

    githubFake.setPull(pull.repository, pull.number, {
      mergeable: 'CONFLICTING',
      reviews: [review('APPROVED')],
    });

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const task: string = await taskOf(fixing);

    expect(await gateById(openGateOf(waiting).id)).toMatchObject({
      status: 'changes_requested',
      decided_by: 'forge',
      comment: `Merge conflict: ${keyOf(pull)} conflicts with its base branch main`,
    });
    expect(task.split(sectionOf(pull))).toHaveLength(2);
    expect(task).not.toContain(`${keyOf(other)}: conflicts`);
    expect(task).not.toContain('Merge conflict: ');
    expect(fixing.pull_requests.map(({ conflicts_with }) => conflicts_with)).toEqual([
      'main',
      undefined,
    ]);

    const again: Ticket = await fix(fixing, [pull, other]);

    await sweep();

    const held: Ticket = await getTicket(waiting.id);

    expect(openGateOf(held).id).toBe(openGateOf(again).id);
    expect(held.pull_requests[0]).not.toHaveProperty('conflicts_with');
    expect(githubFake.mergesOf(pull)).toEqual([]);

    const approval = review('APPROVED', { commit: { oid: FIXED_SHA } });

    githubFake.setPull(pull.repository, pull.number, { reviews: [approval] });
    githubFake.setPull(other.repository, other.number, { reviews: [approval] });

    await vi.waitFor(async () => {
      expect(stateOf(await getTicket(waiting.id))).toEqual({ status: 'done', station: 'deploy' });
    }, WAIT);
    expect(githubFake.mergesOf(pull)).toEqual([expect.objectContaining({ sha: FIXED_SHA })]);
  });

  it('should fix it on R0 too, once GitHub refused the merge before it knew of the conflict', async function () {
    const reviewing: Ticket = await inReview([pull]);

    githubFake.setPull(pull.repository, pull.number, {
      mergeable: 'UNKNOWN',
      failMerge: { status: 405, message: 'Pull Request is not mergeable' },
    });

    const waiting: Ticket = await succeed(reviewing, 'review', reviewResultOf([pull]));

    await sweep();

    expect(openGateOf(await getTicket(waiting.id)).id).toBe(openGateOf(waiting).id);

    conflict(pull);

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);

    expect(await taskOf(fixing)).toContain(sectionOf(pull));
  });

  it('should keep what merged and name only the one GitHub refused', async function () {
    const reviewing: Ticket = await inReview([pull, other]);

    githubFake.setPull(other.repository, other.number, {
      mergeable: 'UNKNOWN',
      failMerge: { status: 405, message: 'Pull Request is not mergeable' },
    });

    const waiting: Ticket = await succeed(reviewing, 'review', reviewResultOf([pull, other]));

    conflict(other);

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const task: string = await taskOf(fixing);

    expect(fixing.pull_requests[0]).toHaveProperty('merged');
    expect(task).toContain(sectionOf(other));
    expect(task).not.toContain(`${keyOf(pull)}: conflicts`);
  });

  it('should merge none of them when one is approved in forge, and fix the conflict', async function () {
    const waiting: Ticket = await atCodeReview([pull, other]);

    // NOTE: one replica may read the conflict before the approval; either way none merges and one run fixes it
    conflict(other);
    await API.decideGate(openGateOf(waiting).id, { status: 'approved' }, headers());

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);

    expect(await taskOf(fixing)).toContain(sectionOf(other));
    expect(githubFake.mergesOf(pull)).toEqual([]);
    expect(githubFake.mergesOf(other)).toEqual([]);
  });

  it('should give one run both the conflict and what a person asked for on GitHub', async function () {
    const waiting: Ticket = await atCodeReview([pull]);

    githubFake.setPull(pull.repository, pull.number, {
      mergeable: 'CONFLICTING',
      reviews: [review('CHANGES_REQUESTED', { body: 'Rename this' })],
    });

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const task: string = await taskOf(fixing);

    expect(await gateById(openGateOf(waiting).id)).toMatchObject({
      status: 'changes_requested',
      decided_by: 'github:octocat',
    });
    expect(task).toContain('Rename this');
    expect(task).toContain(sectionOf(pull));
  });

  it('should keep the conflict in the task of a retry, and drop it once a build reported', async function () {
    const waiting: Ticket = await atCodeReview([pull]);

    conflict(pull);

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const retried: Ticket = await fail(fixing, 'code');

    expect(stationsOf(retried)).toEqual(['plan', 'build', 'review', 'build', 'build']);
    expect(await taskOf(retried)).toContain(sectionOf(pull));

    push(pull);

    const reviewing: Ticket = await succeed(retried, 'code', codeResultOf([pull]));

    expect(reviewing.pull_requests[0]).not.toHaveProperty('conflicts_with');
  });

  it('should leave the gate to a person after two runs in a row, and start again once they ask for changes', async function () {
    const waiting: Ticket = await atCodeReview([pull]);

    conflict(pull);

    const first: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const fixed: Ticket = await fix(first, [pull]);

    conflict(pull);

    const second: Ticket = await reaches(waiting.id, [...stationsOf(fixed), 'build']);
    const last: Ticket = await fix(second, [pull]);

    conflict(pull);
    await sweep();

    const held: Ticket = await getTicket(waiting.id);

    expect(openGateOf(held).id).toBe(openGateOf(last).id);
    expect(held.pull_requests[0]).toMatchObject({
      conflicts_with: 'main',
      merge_error: `${CONFLICT}, which could not be fixed in 2 runs in a row: resolve it by hand, ask for changes, or approve to let forge try again`,
    });

    await API.decideGate(
      openGateOf(held).id,
      { status: 'changes_requested', comment: 'Keep our side' },
      headers(),
    );

    const asked: Ticket = await getTicket(waiting.id);
    const task: string = await taskOf(asked);

    expect(task).toContain('Keep our side');
    expect(task).toContain(sectionOf(pull));

    await fix(asked, [pull]);
    conflict(pull);

    await reaches(waiting.id, [...stationsOf(asked), 'review', 'build']);
  });

  it('should hold the run at a budget gate over the cap, and keep the conflict for it', async function () {
    const created: Ticket = await createTicket('R1');
    const planned: Ticket = await succeed(created, 'plan');
    const built: Ticket = await succeed(planned, 'code', codeResultOf([pull]));
    const waiting: Ticket = await succeedOverCap(built, 'review', reviewResultOf([pull]));

    conflict(pull);

    const held: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await getTicket(waiting.id);

      expect(openGateOf(read).kind).toBe('budget');

      return read;
    }, WAIT);

    expect(stationsOf(held)).toEqual(['plan', 'build', 'review']);

    await API.decideGate(openGateOf(held).id, { status: 'approved' }, headers());

    const fixing: Ticket = await getTicket(waiting.id);

    expect(stationsOf(fixing)).toEqual(['plan', 'build', 'review', 'build']);
    expect(await taskOf(fixing)).toContain(sectionOf(pull));
  });
});
