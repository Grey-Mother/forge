import { RunSummary, Ticket, Gate } from '../../src/servers/tickets/tickets.types';
import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { RunInstructions } from '../../src/servers/tickets/tickets.types';
import { GitHubReview } from '../../src/integrations/github/github.types';
import githubFake, { review } from '../utils/github';
import HttpStatusCodes from 'http-status-codes';
import { buildReplica } from '../utils/replica';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import { vi } from 'vitest';
import { Pool } from 'pg';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('A pull request that conflicts with its base branch at code_review', function () {
  const WAIT: { timeout: number; interval: number } = { timeout: 10_000, interval: 200 };
  // NOTE: longer than RUN_SWEEP_INTERVAL, so a sweep read GitHub
  const SWEPT: number = 2_500;
  const FIXED_SHA: string = 'c'.repeat(40);
  const CONFLICT: string = 'it conflicts with its base branch main';

  interface Answer {
    status: number;
    body: unknown;
  }

  let pull: Pipeline.PullRequestRef;
  let other: Pipeline.PullRequestRef;

  function stationsOf({ runs }: Ticket): string[] {
    const stations: string[] = runs.map(({ station }) => station);

    return stations;
  }

  function keyOf({ repository, number }: Pipeline.PullRequestRef): string {
    const key: string = `${repository.toLowerCase()}#${number}`;

    return key;
  }

  // NOTE: the ticket lists its pull requests by repository
  function shownOf({ pull_requests }: Ticket, wanted: Pipeline.PullRequestRef): unknown {
    const shown: unknown = pull_requests.find((one) => keyOf(one) === keyOf(wanted));

    return shown;
  }

  function sectionOf(conflicting: Pipeline.PullRequestRef): string {
    const section: string = `## Merge conflicts\n- ${keyOf(conflicting)}: conflicts with its base branch main\n\n`;

    return section;
  }

  function conflict({ repository, number }: Pipeline.PullRequestRef): void {
    githubFake.setPull(repository, number, { mergeable: 'CONFLICTING' });
  }

  // NOTE: as if the fix run pushed the merge of the base branch
  function push({ repository, number }: Pipeline.PullRequestRef): void {
    githubFake.setPull(repository, number, {
      mergeable: 'MERGEABLE',
      sha: FIXED_SHA,
      failMerge: undefined,
    });
  }

  // NOTE: the ticket once a sweep moved it to these stations
  async function reaches(id: string, stations: string[]): Promise<Ticket> {
    const moved: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Pipeline.getTicket(id);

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

  async function gateById(id: string): Promise<Answer> {
    const { status, data: body }: AxiosResponse<unknown> = await API.getGateById(
      id,
      Pipeline.headers(),
    );

    const answer: Answer = { status, body };

    return answer;
  }

  // NOTE: the answer for the ticket's gate once it closed for a fix run
  function closedBy(waiting: Ticket, decidedBy: string, comment: string): Answer {
    const gate: Gate = {
      ...Pipeline.decidedGateOf(
        waiting,
        Pipeline.openGateOf(waiting),
        'changes_requested',
        decidedBy,
      ),
      comment,
    };

    const answer: Answer = { status: HttpStatusCodes.OK, body: gate };

    return answer;
  }

  // NOTE: the ticket after its fix run pushed and the review approved it
  async function fix(fixing: Ticket, pulls: Pipeline.PullRequestRef[]): Promise<Ticket> {
    pulls.forEach(push);

    const reviewing: Ticket = await Pipeline.succeed(fixing, 'code', Pipeline.codeResultOf(pulls));
    const waiting: Ticket = await Pipeline.succeed(
      reviewing,
      'review',
      Pipeline.reviewResultOf(pulls),
    );

    return waiting;
  }

  beforeEach(function () {
    pull = Pipeline.newPullRequest();
    other = Pipeline.newPullRequest('Grey-Mother/agent');
  });

  it('should fix it in a build run, then wait at a new gate where the older approval merges nothing', async function () {
    const waiting: Ticket = await Pipeline.atCodeReview([pull, other]);

    githubFake.setPull(pull.repository, pull.number, {
      mergeable: 'CONFLICTING',
      reviews: [review('APPROVED')],
    });

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const task: string = await taskOf(fixing);

    expect(await gateById(Pipeline.openGateOf(waiting).id)).toEqual(
      closedBy(
        waiting,
        'forge',
        `Merge conflict: ${keyOf(pull)} conflicts with its base branch main`,
      ),
    );
    expect(task.split(sectionOf(pull))).toHaveLength(2);
    expect(task).not.toContain(`${keyOf(other)}: conflicts`);
    expect(task).not.toContain('Merge conflict: ');
    expect(shownOf(fixing, pull)).toMatchObject({ conflicts_with: 'main' });
    expect(shownOf(fixing, other)).not.toHaveProperty('conflicts_with');

    const again: Ticket = await fix(fixing, [pull, other]);

    await sweep();

    const held: Ticket = await Pipeline.getTicket(waiting.id);

    expect(Pipeline.openGateOf(held).id).toBe(Pipeline.openGateOf(again).id);
    expect(shownOf(held, pull)).not.toHaveProperty('conflicts_with');
    expect(githubFake.mergesOf(pull)).toEqual([]);

    const approval: GitHubReview = review('APPROVED', { commit: { oid: FIXED_SHA } });

    githubFake.setPull(pull.repository, pull.number, { reviews: [approval] });
    githubFake.setPull(other.repository, other.number, { reviews: [approval] });

    await vi.waitFor(async () => {
      expect(Pipeline.stateOf(await Pipeline.getTicket(waiting.id))).toEqual({
        status: 'done',
        station: 'deploy',
      });
    }, WAIT);
    expect(githubFake.mergesOf(pull)).toEqual([expect.objectContaining({ sha: FIXED_SHA })]);
  });

  // NOTE: not through the API: it has no way to make two replicas sweep at the same moment
  it('should start one run when replicas sweep at once', async function () {
    const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
    const replicas: TicketsService[] = [buildReplica(pool), buildReplica(pool)];
    const waiting: Ticket = await Pipeline.atCodeReview([pull]);

    conflict(pull);
    await Promise.all(replicas.map((replica) => replica.sweepReviews()));
    await pool.end();
    // NOTE: the running forge sweeps too, so it is a third one
    await sweep();

    const fixing: Ticket = await Pipeline.getTicket(waiting.id);

    expect(stationsOf(fixing)).toEqual(['plan', 'build', 'review', 'build']);
    expect(await gateById(Pipeline.openGateOf(waiting).id)).toEqual(
      closedBy(
        waiting,
        'forge',
        `Merge conflict: ${keyOf(pull)} conflicts with its base branch main`,
      ),
    );
  });

  it('should fix it on R0 too, once GitHub refused the merge before it knew of the conflict', async function () {
    const reviewing: Ticket = await Pipeline.inReview([pull]);

    githubFake.setPull(pull.repository, pull.number, {
      mergeable: 'UNKNOWN',
      failMerge: { status: 405, message: 'Pull Request is not mergeable' },
    });

    const waiting: Ticket = await Pipeline.succeed(
      reviewing,
      'review',
      Pipeline.reviewResultOf([pull]),
    );

    await sweep();

    expect(Pipeline.openGateOf(await Pipeline.getTicket(waiting.id)).id).toBe(
      Pipeline.openGateOf(waiting).id,
    );

    conflict(pull);

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);

    expect(await taskOf(fixing)).toContain(sectionOf(pull));
  });

  it('should keep what merged and name only the one GitHub refused', async function () {
    const reviewing: Ticket = await Pipeline.inReview([pull, other]);

    githubFake.setPull(other.repository, other.number, {
      mergeable: 'UNKNOWN',
      failMerge: { status: 405, message: 'Pull Request is not mergeable' },
    });

    const waiting: Ticket = await Pipeline.succeed(
      reviewing,
      'review',
      Pipeline.reviewResultOf([pull, other]),
    );

    conflict(other);

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const task: string = await taskOf(fixing);

    expect(shownOf(fixing, pull)).toHaveProperty('merged');
    expect(task).toContain(sectionOf(other));
    expect(task).not.toContain(`${keyOf(pull)}: conflicts`);
  });

  it('should merge none of them when one is approved in forge, and fix the conflict', async function () {
    const waiting: Ticket = await Pipeline.atCodeReview([pull, other]);

    // NOTE: one replica may read the conflict before the approval; either way none merges and one run fixes it
    conflict(other);
    await API.decideGate(
      Pipeline.openGateOf(waiting).id,
      { status: 'approved' },
      Pipeline.headers(),
    );

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);

    expect(await taskOf(fixing)).toContain(sectionOf(other));
    expect(githubFake.mergesOf(pull)).toEqual([]);
    expect(githubFake.mergesOf(other)).toEqual([]);
  });

  it('should give one run both the conflict and what a person asked for on GitHub', async function () {
    const waiting: Ticket = await Pipeline.atCodeReview([pull]);

    githubFake.setPull(pull.repository, pull.number, {
      mergeable: 'CONFLICTING',
      reviews: [review('CHANGES_REQUESTED', { body: 'Rename this' })],
    });

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const task: string = await taskOf(fixing);

    expect(await gateById(Pipeline.openGateOf(waiting).id)).toEqual(
      closedBy(waiting, 'github:octocat', `${keyOf(pull)}: Rename this`),
    );
    expect(task).toContain('Rename this');
    expect(task).toContain(sectionOf(pull));
  });

  it('should keep the conflict in the task of a retry, and drop it once a build reported', async function () {
    const waiting: Ticket = await Pipeline.atCodeReview([pull]);

    conflict(pull);

    const fixing: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const retried: Ticket = await Pipeline.fail(fixing, 'code');

    expect(stationsOf(retried)).toEqual(['plan', 'build', 'review', 'build', 'build']);
    expect(await taskOf(retried)).toContain(sectionOf(pull));

    push(pull);

    const reviewing: Ticket = await Pipeline.succeed(
      retried,
      'code',
      Pipeline.codeResultOf([pull]),
    );

    expect(reviewing.pull_requests[0]).not.toHaveProperty('conflicts_with');
  });

  it('should leave the gate to a person after two runs in a row, and start again once they ask for changes', async function () {
    const waiting: Ticket = await Pipeline.atCodeReview([pull]);

    conflict(pull);

    const first: Ticket = await reaches(waiting.id, ['plan', 'build', 'review', 'build']);
    const fixed: Ticket = await fix(first, [pull]);

    conflict(pull);

    const second: Ticket = await reaches(waiting.id, [...stationsOf(fixed), 'build']);
    const last: Ticket = await fix(second, [pull]);

    conflict(pull);
    await sweep();

    const held: Ticket = await Pipeline.getTicket(waiting.id);

    expect(Pipeline.openGateOf(held).id).toBe(Pipeline.openGateOf(last).id);
    expect(held.pull_requests[0]).toMatchObject({
      conflicts_with: 'main',
      merge_error: `${CONFLICT}, which could not be fixed in 2 runs in a row: resolve it by hand, ask for changes, or approve to let forge try again`,
    });

    await API.decideGate(
      Pipeline.openGateOf(held).id,
      { status: 'changes_requested', comment: 'Keep our side' },
      Pipeline.headers(),
    );

    const asked: Ticket = await Pipeline.getTicket(waiting.id);
    const task: string = await taskOf(asked);

    expect(task).toContain('Keep our side');
    expect(task).toContain(sectionOf(pull));

    await fix(asked, [pull]);
    conflict(pull);

    await reaches(waiting.id, [...stationsOf(asked), 'review', 'build']);
  });

  it('should hold the run at a budget gate over the cap, and keep the conflict for it', async function () {
    const created: Ticket = await Pipeline.createTicket('R1');
    const planned: Ticket = await Pipeline.succeed(created, 'plan');
    const built: Ticket = await Pipeline.succeed(planned, 'code', Pipeline.codeResultOf([pull]));
    const waiting: Ticket = await Pipeline.succeedOverCap(
      built,
      'review',
      Pipeline.reviewResultOf([pull]),
    );

    conflict(pull);

    const held: Ticket = await vi.waitFor(async () => {
      const read: Ticket = await Pipeline.getTicket(waiting.id);

      expect(Pipeline.openGateOf(read).kind).toBe('budget');

      return read;
    }, WAIT);

    expect(stationsOf(held)).toEqual(['plan', 'build', 'review']);

    await API.decideGate(Pipeline.openGateOf(held).id, { status: 'approved' }, Pipeline.headers());

    const fixing: Ticket = await Pipeline.getTicket(waiting.id);

    expect(stationsOf(fixing)).toEqual(['plan', 'build', 'review', 'build']);
    expect(await taskOf(fixing)).toContain(sectionOf(pull));
  });
});
