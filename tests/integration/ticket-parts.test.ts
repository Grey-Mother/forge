import { TicketsService } from '../../src/servers/tickets/tickets.service';
import { buildReportedParts, buildReportedPart } from '../utils/builders';
import { Artifact } from '../../src/servers/artifacts/artifacts.types';
import { TicketsModel } from '../../src/servers/tickets/tickets.model';
import * as Types from '../../src/servers/tickets/tickets.types';
import { deliver, pullRequestEvent } from '../utils/hooks';
import HttpStatusCodes from 'http-status-codes';
import { buildReplica } from '../utils/replica';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import { MockInstance, vi } from 'vitest';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import { Context } from 'koa';
import DB from '../utils/db';
import { Pool } from 'pg';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('Epics and their tasks', function () {
  const FAMILY_FIELDS: string[] = [
    'parent',
    'part_number',
    'start_by_hand',
    'parts_paused',
    'parts_progress',
    'proposed_parts',
    'parts',
  ];

  let epic: Types.Ticket;

  // NOTE: a ticket as the list shows it; each test ticket has a user of its own
  async function listed({ id, user_id }: Types.Ticket): Promise<Types.TicketSummary | undefined> {
    const { data: page }: AxiosResponse<Types.TicketList> = await API.listTickets(
      { user_id },
      Pipeline.headers(),
    );

    const found: Types.TicketSummary | undefined = page.data.find((ticket) => ticket.id === id);

    return found;
  }

  function familyFieldsOf(ticket: object): string[] {
    const fields: string[] = Object.keys(ticket);
    const shown: string[] = fields.filter((field) => FAMILY_FIELDS.includes(field));

    return shown;
  }

  // NOTE: in the database directly: no API ends a ticket, as it is done only once GitHub merged its pull requests
  async function finish({ id }: Types.Ticket): Promise<void> {
    await DB.finishTicket(id);
  }

  async function cancel({ id }: Types.Ticket): Promise<void> {
    await API.updateTicket(id, { status: 'cancelled' }, Pipeline.headers());
  }

  function partOf(ticket: Types.Ticket, fields: Partial<Types.TicketPart>): Types.TicketPart {
    const { id, key, title, status, station, repositories }: Types.Ticket = ticket;
    const part: Types.TicketPart = {
      number: 1,
      id,
      key,
      title,
      status,
      station,
      repositories,
      waits_for: [],
      start_by_hand: false,
      needs_person: false,
      ...fields,
    };

    return part;
  }

  beforeEach(async function () {
    githubFake.reset();

    epic = await Pipeline.createBacklogTicket('R1');
  });

  describe('When reading them', function () {
    it('should show the tasks in number order on the ticket, and the same progress in the list', async function () {
      const third: Types.Ticket = await Pipeline.addTask(epic, 3, { start_by_hand: true });
      const first: Types.Ticket = await Pipeline.addTask(epic, 1);
      const second: Types.Ticket = await Pipeline.addTask(epic, 2, {
        waits_for: [third.key, first.key],
      });

      const read: Types.Ticket = await Pipeline.getTicket(epic.id);
      const summary: Types.TicketSummary | undefined = await listed(epic);

      expect(read).toEqual({
        ...epic,
        parts_paused: false,
        parts_progress: {
          total: 3,
          done: 0,
          cancelled: 0,
          running: 0,
          needs_person: 1,
          cost_usd: 0,
        },
        parts: [
          partOf(first, {}),
          partOf(second, { number: 2, waits_for: [1, 3] }),
          partOf(third, { number: 3, start_by_hand: true, needs_person: true }),
        ],
      });

      expect(summary).toEqual(Pipeline.summaryOf(read));
      expect(summary).not.toHaveProperty('parts');
    });

    it('should show a task with its epic, the same in the list', async function () {
      const byHand: Types.Ticket = await Pipeline.addTask(epic, 2, { start_by_hand: true });
      const other: Types.Ticket = await Pipeline.addTask(epic, 1);
      const summary: Types.TicketSummary | undefined = await listed(byHand);
      const { id, key, title, status }: Types.Ticket = epic;

      expect(byHand).toMatchObject({
        parent: { id, key, title, status, parts_total: 2 },
        part_number: 2,
        start_by_hand: true,
      });

      expect(other).not.toHaveProperty('start_by_hand');
      expect(summary).toEqual(Pipeline.summaryOf(byHand));
    });

    it('should show none of the fields on an ordinary ticket', async function () {
      const summary: Types.TicketSummary | undefined = await listed(epic);
      const shown: string[] = [...familyFieldsOf(epic), ...familyFieldsOf(summary ?? {})];

      expect(summary).toBeDefined();
      expect(shown).toEqual([]);
    });

    it('should keep the highest number as the total of a task when a lower one is deleted', async function () {
      await Pipeline.addTask(epic, 1);
      const second: Types.Ticket = await Pipeline.addTask(epic, 2);
      await Pipeline.addTask(epic, 3);
      const fourth: Types.Ticket = await Pipeline.addTask(epic, 4);

      await Pipeline.deleteTicket(second);

      const task: Types.Ticket = await Pipeline.getTicket(fourth.id);
      const read: Types.Ticket = await Pipeline.getTicket(epic.id);

      expect(task.parent?.parts_total).toBe(4);
      expect(read.parts_progress?.total).toBe(3);
    });

    it('should add the cost of the tasks to that of the epic, to the cent fraction', async function () {
      const costly: Types.Ticket = await Pipeline.succeedWithCost(0.5);
      const first: Types.Ticket = await Pipeline.succeedWithCost(0.2);
      const second: Types.Ticket = await Pipeline.succeedWithCost(0.1);

      // NOTE: in the database directly: no API makes a ticket a task yet
      await DB.setPart(first.id, { parent_id: costly.id, part_number: 1 });
      await DB.setPart(second.id, { parent_id: costly.id, part_number: 2 });

      const read: Types.Ticket = await Pipeline.getTicket(costly.id);

      expect(read.cost_usd).toBe(0.5);
      expect(read.parts_progress?.cost_usd).toBe(0.8);
    });

    it('should give two epics on one page each their own tasks', async function () {
      const other: Types.Ticket = await Pipeline.createBacklogTicket('R1');

      await Pipeline.addTask(epic, 1);
      await Pipeline.addTask(other, 1);
      await Pipeline.addTask(other, 2);

      // NOTE: the newest tickets of every user, so both epics are on it
      const { data: page }: AxiosResponse<Types.TicketList> = await API.listTickets(
        { limit: 50 },
        Pipeline.headers(),
      );

      const totals: (number | undefined)[] = [epic, other].map(
        ({ id }) => page.data.find((ticket) => ticket.id === id)?.parts_progress?.total,
      );

      expect(totals).toEqual([1, 2]);
    });

    it('should answer the tasks of a deleted epic as ordinary tickets', async function () {
      const task: Types.Ticket = await Pipeline.addTask(epic, 1, { start_by_hand: true });

      await Pipeline.deleteTicket(epic);

      const read: Types.Ticket = await Pipeline.getTicket(task.id);
      const shown: string[] = familyFieldsOf(read);

      expect(shown).toEqual([]);
    });

    it('should count for needs_person a cancelled ticket a task waits for, outside the epic too', async function () {
      const outside: Types.Ticket = await Pipeline.createBacklogTicket('R1');
      const first: Types.Ticket = await Pipeline.addTask(epic, 1);

      await Pipeline.addTask(epic, 2, { waits_for: [first.key] });
      await Pipeline.addTask(epic, 3, { waits_for: [outside.key] });
      await Pipeline.addTask(epic, 4);
      await cancel(first);
      await cancel(outside);

      const { parts = [], parts_progress }: Types.Ticket = await Pipeline.getTicket(epic.id);
      const summary: Types.TicketSummary | undefined = await listed(epic);
      const needing: boolean[] = parts.map(({ needs_person }) => needs_person);
      const waiting: number[][] = parts.map(({ waits_for }) => waits_for);

      expect(needing).toEqual([false, true, true, false]);
      expect(waiting).toEqual([[], [1], [], []]);
      expect(parts_progress).toMatchObject({ total: 4, cancelled: 1, needs_person: 2 });
      expect(summary?.parts_progress).toEqual(parts_progress);
    });
  });

  describe('When a plan proposes parts', function () {
    const repositories: string[] = ['Grey-Mother/forge'];

    let planned: Types.Ticket;

    async function decide(
      ticket: Types.Ticket,
      input: Types.DecideGateInput,
    ): Promise<Types.Ticket> {
      const { id }: Types.OpenGate = Pipeline.openGateOf(ticket);

      await API.decideGate(id, input, Pipeline.headers());

      const decided: Types.Ticket = await Pipeline.getTicket(ticket.id);

      return decided;
    }

    beforeEach(async function () {
      const created: Types.Ticket = await Pipeline.createTicket('R2');

      planned = await Pipeline.succeed(created, 'plan', {
        repositories,
        parts: buildReportedParts(2),
      });
    });

    it('should show them at the plan gate, the same in the list, and no more once approved', async function () {
      const summary: Types.TicketSummary | undefined = await listed(planned);
      const { title }: Record<string, unknown> = buildReportedPart();
      const approved: Types.Ticket = await decide(planned, {
        status: 'approved',
        split: false,
      });

      expect(planned.proposed_parts).toEqual([
        { number: 1, title, repositories, waits_for: [], start_by_hand: false },
        { number: 2, title, repositories, waits_for: [1], start_by_hand: false },
      ]);

      expect(summary).toEqual(Pipeline.summaryOf(planned));
      expect(approved).not.toHaveProperty('proposed_parts');
    });

    it.each<{ name: string; result: Record<string, unknown>; expected?: number }>([
      {
        name: 'those of the new plan',
        result: { repositories, parts: buildReportedParts(3) },
        expected: 3,
      },
      { name: 'none when the new plan has none', result: { repositories } },
    ])('should show $name after changes were asked for', async function ({ result, expected }) {
      const asked: Types.Ticket = await decide(planned, {
        status: 'changes_requested',
        comment: 'Split it another way',
      });

      const replanned: Types.Ticket = await Pipeline.succeed(asked, 'plan', result);

      expect(asked).not.toHaveProperty('proposed_parts');
      expect(replanned.gate?.kind).toBe('plan_approval');
      expect(replanned.proposed_parts?.length).toBe(expected);
    });

    it('should show none at a budget gate', async function () {
      const created: Types.Ticket = await Pipeline.createTicket('R1');
      const proposed: Types.Ticket = await Pipeline.succeedOverCap(created, 'plan', {
        repositories,
        parts: buildReportedParts(2),
      });

      const waiting: Types.Ticket = await decide(proposed, { status: 'approved', split: false });

      expect(proposed.gate?.kind).toBe('plan_approval');
      expect(proposed.proposed_parts).toHaveLength(2);
      expect(waiting.gate?.kind).toBe('budget');
      expect(waiting).not.toHaveProperty('proposed_parts');
    });
  });

  describe('When a plan is split', function () {
    // NOTE: longer than RUN_SWEEP_INTERVAL, so the running forge swept
    const SWEPT: number = 2_500;
    const WAIT: { timeout: number; interval: number } = { timeout: 10_000, interval: 200 };
    const DONE: Partial<Types.Ticket> = { status: 'done', station: 'deploy' };
    const CANCELLED: Partial<Types.Ticket> = { status: 'cancelled', station: 'plan' };
    const OPEN: Partial<Types.Ticket> = { status: 'in_progress', station: 'plan' };
    // NOTE: two tasks that wait for nothing, in two repositories, and one that waits for both
    const DIAMOND: Record<string, unknown>[] = [
      buildReportedPart({ title: 'The API' }),
      buildReportedPart({ title: 'The agent', repositories: ['Grey-Mother/agent'] }),
      buildReportedPart({ title: 'The page', waits_for: [1, 2] }),
    ];

    async function sweep(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, SWEPT));
    }

    async function splitInto(
      parts: Record<string, unknown>[],
      level: Types.RiskLevel = 'R0',
    ): Promise<void> {
      const waiting: Types.Ticket = await Pipeline.atEpicApproval(parts, level);

      epic = await Pipeline.split(waiting);
    }

    async function taskOf(number: number): Promise<Types.Ticket> {
      const { parts = [] }: Types.Ticket = await Pipeline.getTicket(epic.id);
      const part: Types.TicketPart | undefined = parts.find((task) => task.number === number);

      if (!part) throw new Error(`Epic '${epic.id}' has no task ${number}`);

      const task: Types.Ticket = await Pipeline.getTicket(part.id);

      return task;
    }

    // NOTE: what a task takes over from its epic
    function inheritedOf(ticket: Types.Ticket): Partial<Types.Ticket> {
      const { type, origin, risk, organization }: Types.Ticket = ticket;
      const { tags, priority, project_id, user_id }: Types.Ticket = ticket;

      return { type, origin, risk, organization, tags, priority, project_id, user_id };
    }

    // NOTE: the station and attempt of each run of a task
    async function runsOf(number: number): Promise<string[]> {
      const { runs }: Types.Ticket = await taskOf(number);
      const shown: string[] = runs.map(({ station, attempt }) => `${station}:${attempt}`);

      return shown;
    }

    // NOTE: builds and approves an R0 task, which forge then merges
    async function finishTask(
      number: number,
      pulls: Pipeline.PullRequestRef[] = [Pipeline.newPullRequest()],
    ): Promise<void> {
      const task: Types.Ticket = await taskOf(number);
      const reviewing: Types.Ticket = await Pipeline.build(task, pulls);
      const done: Types.Ticket = await Pipeline.succeed(
        reviewing,
        'review',
        Pipeline.reviewResultOf(pulls),
      );

      expect(Pipeline.stateOf(done)).toEqual(DONE);
    }

    async function change(
      { id }: Types.Ticket,
      input: Types.UpdateTicketInput,
    ): Promise<{ status: number; body: unknown }> {
      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        id,
        input,
        Pipeline.headers(),
      );

      return { status, body };
    }

    async function reachesEpic(expected: Partial<Types.Ticket>): Promise<void> {
      await vi.waitFor(async () => {
        const read: Types.Ticket = await Pipeline.getTicket(epic.id);

        expect(Pipeline.stateOf(read)).toEqual(expected);
      }, WAIT);
    }

    async function reachesRuns(number: number, expected: string[]): Promise<void> {
      await vi.waitFor(async () => {
        expect(await runsOf(number)).toEqual(expected);
      }, WAIT);
    }

    it('should wait at the plan gate on R0 too, as a person chooses how to build it', async function () {
      const waiting: Types.Ticket = await Pipeline.atEpicApproval(DIAMOND, 'R0');

      expect(waiting).toMatchObject({ status: 'waiting', station: 'plan' });
      expect(waiting.gate?.kind).toBe('plan_approval');
    });

    it('should make one task per part with what the epic has, and start those that wait for nothing', async function () {
      const waiting: Types.Ticket = await Pipeline.atEpicApproval(DIAMOND);

      await Pipeline.attachPlan(waiting.id, 'The old plan');

      const { data: design }: AxiosResponse<Artifact> = await API.createArtifact(
        { type: 'design', name: 'Design', content: 'A page' },
        Pipeline.headers(),
      );

      await API.attachArtifacts(waiting.id, [design], Pipeline.headers());

      const plan: Artifact = await Pipeline.attachPlan(waiting.id, 'The plan');

      epic = await Pipeline.split(waiting);

      const tasks: Types.Ticket[] = [await taskOf(1), await taskOf(2), await taskOf(3)];
      const [first, second, third]: Types.Ticket[] = tasks;

      expect(Pipeline.stateOf(epic)).toEqual(OPEN);
      expect(epic.runs.map(({ station }) => station)).toEqual(['plan']);
      expect(epic.parts_progress).toMatchObject({ total: 3, done: 0, running: 2 });

      tasks.forEach((task, index) => {
        const { title, description, done, repositories }: Record<string, unknown> = DIAMOND[index];

        expect(task).toMatchObject({
          title,
          description:
            `This is task ${index + 1} of 3 of ${epic.key}. The attached plan covers all tasks: ` +
            'build **only this one**. The tasks it waits for are merged, so where their code differs ' +
            'from the plan, follow the code. Where this text differs from the plan, follow this text.' +
            `\n\n${description}`,
          dod: done,
          repositories,
          parent: { id: epic.id, parts_total: 3 },
          part_number: index + 1,
        });

        expect(inheritedOf(task)).toEqual(inheritedOf(epic));
        expect(task.artifacts.map(({ id }) => id).toSorted()).toEqual(
          [design.id, plan.id].toSorted(),
        );
      });

      expect([first, second, third].map(Pipeline.stateOf)).toEqual([
        { status: 'in_progress', station: 'build' },
        { status: 'in_progress', station: 'build' },
        { status: 'ready', station: 'intake' },
      ]);

      expect(third.waits_for.map(({ id }) => id).toSorted()).toEqual(
        [first.id, second.id].toSorted(),
      );

      expect([await runsOf(1), await runsOf(2), await runsOf(3)]).toEqual([
        ['build:1'],
        ['build:1'],
        [],
      ]);
    });

    // NOTE: not through the API: no call makes Postgres refuse the second task alone
    it('should create no task and leave the gate open when the second task cannot be saved', async function () {
      const err: Error = new Error('connection lost');
      const waiting: Types.Ticket = await Pipeline.atEpicApproval(DIAMOND);

      await Pipeline.attachPlan(waiting.id, 'The plan');

      const before: Types.Ticket = await Pipeline.getTicket(waiting.id);
      const { id: gateId }: Types.OpenGate = Pipeline.openGateOf(before);
      const { data: gate }: AxiosResponse<Types.Gate> = await API.getGateById(
        gateId,
        Pipeline.headers(),
      );

      const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
      const replica: TicketsService = buildReplica(pool);
      const create: TicketsModel['create'] = TicketsModel.prototype.create;
      const creating: MockInstance<TicketsModel['create']> = vi
        .spyOn(TicketsModel.prototype, 'create')
        .mockImplementationOnce(function (this: TicketsModel, ...input) {
          const task: Promise<Types.PipelineTicket> = create.apply(this, input);

          return task;
        })
        .mockRejectedValueOnce(err);

      const ctx: Context = {
        context: {},
        state: { gate },
        get: () => before.user_id,
      } as unknown as Context;

      const [decided]: PromiseSettledResult<Types.Gate>[] = await Promise.allSettled([
        replica.decideGate(ctx, { status: 'approved', split: true }),
      ]);

      const calls: number = creating.mock.calls.length;

      creating.mockRestore();
      await pool.end();

      const { data: page }: AxiosResponse<Types.TicketList> = await API.listTickets(
        { user_id: before.user_id },
        Pipeline.headers(),
      );

      expect(decided).toEqual({ status: 'rejected', reason: err });
      expect(calls).toBe(2);
      expect(await Pipeline.getTicket(before.id)).toEqual(before);
      expect(page.data.map(({ id }) => id)).toEqual([before.id]);
    });

    it('should hold a task whose own spend reached its cap at a budget gate at build', async function () {
      const pulls: Pipeline.PullRequestRef[] = [Pipeline.newPullRequest()];

      await splitInto(buildReportedParts(2), 'R1');

      const first: Types.Ticket = await taskOf(1);
      const reviewing: Types.Ticket = await Pipeline.build(first, pulls);
      const held: Types.Ticket = await Pipeline.succeedOverCap(
        reviewing,
        'review',
        Pipeline.reviewResultOf(pulls, 'request_changes'),
      );

      await sweep();

      expect(Pipeline.stateOf(held)).toEqual({
        status: 'waiting',
        station: 'build',
        gate: { id: expect.any(String), kind: 'budget', created: expect.any(String) },
      });

      expect(await runsOf(1)).toEqual(['build:1', 'review:1']);
      expect(await runsOf(2)).toEqual([]);
      await reachesEpic(OPEN);
    });

    it('should start each task when what it waits for is done, and be done with the last', async function () {
      await splitInto(buildReportedParts(3));

      expect([await runsOf(2), await runsOf(3)]).toEqual([[], []]);

      await finishTask(1);
      await reachesRuns(2, ['build:1']);

      expect(await runsOf(3)).toEqual([]);

      await finishTask(2);
      await reachesRuns(3, ['build:1']);
      await reachesEpic(OPEN);
      await finishTask(3);
      await reachesEpic(DONE);

      const { parts_progress }: Types.Ticket = await Pipeline.getTicket(epic.id);

      expect(parts_progress).toMatchObject({ total: 3, done: 3 });
    });

    it('should start a task once when the two it waits for are merged at the same time', async function () {
      const pulls: Pipeline.PullRequestRef[] = [
        Pipeline.newPullRequest(),
        Pipeline.newPullRequest('Grey-Mother/agent'),
      ];

      await splitInto(DIAMOND, 'R1');

      for (const [index, pull] of pulls.entries()) {
        const task: Types.Ticket = await taskOf(index + 1);
        const reviewing: Types.Ticket = await Pipeline.build(task, [pull]);
        const waiting: Types.Ticket = await Pipeline.succeed(
          reviewing,
          'review',
          Pipeline.reviewResultOf([pull]),
        );

        expect(waiting.gate?.kind).toBe('code_review');
      }

      const responses: AxiosResponse<unknown>[] = await Promise.all(
        pulls.map((pull) => deliver(pullRequestEvent(pull, 'octocat'))),
      );

      await reachesRuns(3, ['build:1']);
      await sweep();

      expect(responses.map(({ status, data: body }) => ({ status, body }))).toEqual([
        { status: HttpStatusCodes.OK, body: 'OK' },
        { status: HttpStatusCodes.OK, body: 'OK' },
      ]);

      expect(await runsOf(3)).toEqual(['build:1']);
    });

    // NOTE: not through the API: no call stops forge between a task's end and the next start, nor makes replicas sweep at once
    it('should start the next task once when forge stopped after a task was done', async function () {
      const pool: Pool = new Pool({ connectionString: process.env.DATABASE_URL });
      const replicas: TicketsService[] = [buildReplica(pool), buildReplica(pool)];

      await splitInto(buildReportedParts(2));

      const first: Types.Ticket = await taskOf(1);

      await finish(first);
      await Promise.all(replicas.map((replica) => replica.sweep()));
      await pool.end();
      await sweep();

      expect(await runsOf(2)).toEqual(['build:1']);
    });

    it('should start nothing while paused, but let a person start a task, and go on once resumed', async function () {
      await splitInto([
        buildReportedPart(),
        buildReportedPart({ waits_for: [1] }),
        buildReportedPart({ repositories: ['Grey-Mother/agent'], waits_for: [1] }),
        buildReportedPart({ waits_for: [2] }),
      ]);

      await change(epic, { parts_paused: true });
      await finishTask(1);
      await sweep();

      expect([await runsOf(2), await runsOf(3)]).toEqual([[], []]);

      const fourth: Types.Ticket = await taskOf(4);
      const refused: { status: number; body: unknown } = await change(fourth, {
        status: 'in_progress',
      });

      const second: Types.Ticket = await taskOf(2);
      const { id, key, title, station, status }: Types.Ticket = second;
      const started: { status: number; body: unknown } = await change(second, {
        status: 'in_progress',
      });

      expect(refused).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `The ticket was not started, as it waits for others: ${key} is not started yet`,
          unfinished: [{ id, key, title, station, status }],
        },
      });

      expect(started).toEqual({ status: HttpStatusCodes.OK, body: await taskOf(2) });
      expect(await runsOf(2)).toEqual(['build:1']);
      expect(await runsOf(3)).toEqual([]);

      await change(epic, { parts_paused: false });

      expect([await runsOf(3), await runsOf(4)]).toEqual([['build:1'], []]);
    });

    it('should start nothing of a cancelled epic, but let a person start a task', async function () {
      await splitInto(buildReportedParts(2));
      await cancel(epic);
      await finishTask(1);
      await sweep();

      expect(await runsOf(2)).toEqual([]);

      const second: Types.Ticket = await taskOf(2);
      const started: { status: number; body: unknown } = await change(second, {
        status: 'in_progress',
      });

      expect(started).toEqual({ status: HttpStatusCodes.OK, body: await taskOf(2) });
      expect(await runsOf(2)).toEqual(['build:1']);
      await reachesEpic(CANCELLED);
    });

    it('should leave a task that a person starts by hand until they do, and start it at build', async function () {
      await splitInto([
        buildReportedPart({ start_by_hand: true }),
        buildReportedPart({ waits_for: [1] }),
      ]);

      await sweep();

      expect(await runsOf(1)).toEqual([]);

      const first: Types.Ticket = await taskOf(1);
      const started: { status: number; body: unknown } = await change(first, {
        status: 'in_progress',
      });

      expect(started).toEqual({ status: HttpStatusCodes.OK, body: await taskOf(1) });
      expect(await runsOf(1)).toEqual(['build:1']);
    });

    it.each<{ name: string; paused: boolean; finishes: boolean; expected: Partial<Types.Ticket> }>([
      { name: 'done with one done task', paused: false, finishes: true, expected: DONE },
      { name: 'done while paused', paused: true, finishes: true, expected: DONE },
      { name: 'cancelled with none', paused: false, finishes: false, expected: CANCELLED },
      { name: 'cancelled while paused', paused: true, finishes: false, expected: CANCELLED },
    ])(
      'should end as $name when the rest is cancelled',
      async function ({ paused, finishes, expected }) {
        await splitInto(buildReportedParts(2));
        await change(epic, { parts_paused: paused });

        const first: Types.Ticket = await taskOf(1);
        const second: Types.Ticket = await taskOf(2);

        await (finishes ? finishTask(1) : cancel(first));
        await reachesEpic(OPEN);
        await cancel(second);
        await reachesEpic(expected);
      },
    );

    it.each<{ name: string; retried: boolean; expected: Partial<Types.Ticket> }>([
      { name: 'retried', retried: true, expected: DONE },
      { name: 'cancelled', retried: false, expected: CANCELLED },
    ])(
      'should stay open while a task waits after its build failed twice, and end once it is $name',
      async function ({ retried, expected }) {
        await splitInto(buildReportedParts(2));

        const first: Types.Ticket = await taskOf(1);
        const second: Types.Ticket = await taskOf(2);
        const again: Types.Ticket = await Pipeline.fail(first, 'code');
        const failed: Types.Ticket = await Pipeline.fail(again, 'code');

        await sweep();

        expect(Pipeline.stateOf(failed)).toEqual({ status: 'waiting', station: 'build' });
        expect(await runsOf(2)).toEqual([]);
        await reachesEpic(OPEN);
        await cancel(second);
        await reachesEpic(OPEN);

        if (retried) {
          await change(failed, { status: 'in_progress' });
          await finishTask(1);
        } else {
          await cancel(failed);
        }

        await reachesEpic(expected);
      },
    );

    it('should start no task of a deleted epic, as it is then an ordinary ticket', async function () {
      await splitInto(buildReportedParts(2));

      const second: Types.Ticket = await taskOf(2);
      const first: Types.Ticket = await taskOf(1);

      await Pipeline.deleteTicket(epic);
      await finish(first);
      await sweep();

      const { status, station, runs }: Types.Ticket = await Pipeline.getTicket(second.id);

      expect({ status, station, runs }).toEqual({ status: 'ready', station: 'intake', runs: [] });
    });

    it('should not start the next task while a fix for a review runs, only once that is merged', async function () {
      const pulls: Pipeline.PullRequestRef[] = [Pipeline.newPullRequest()];

      await splitInto(buildReportedParts(2));

      const first: Types.Ticket = await taskOf(1);
      const reviewing: Types.Ticket = await Pipeline.build(first, pulls);
      const fixing: Types.Ticket = await Pipeline.succeed(
        reviewing,
        'review',
        Pipeline.reviewResultOf(pulls, 'request_changes'),
      );

      await sweep();

      expect(Pipeline.stateOf(fixing)).toEqual({ status: 'in_progress', station: 'build' });
      expect(await runsOf(1)).toHaveLength(3);
      expect(await runsOf(2)).toEqual([]);

      await finishTask(1, pulls);
      await reachesRuns(2, ['build:1']);
    });

    it('should not start the next task while one waits at ui_check', async function () {
      await splitInto(buildReportedParts(2), 'R1');

      const first: Types.Ticket = await taskOf(1);
      const result: Record<string, unknown> = await Pipeline.shownCodeResultOf([
        Pipeline.newPullRequest(),
      ]);

      const waiting: Types.Ticket = await Pipeline.succeed(first, 'code', result);

      await sweep();

      expect(waiting.gate?.kind).toBe('ui_check');
      expect(await runsOf(2)).toEqual([]);
      await reachesEpic(OPEN);
    });

    it('should not start the next task while one of two pull requests is merged', async function () {
      const pulls: Pipeline.PullRequestRef[] = [
        Pipeline.newPullRequest(),
        Pipeline.newPullRequest('Grey-Mother/agent'),
      ];

      const [merged, rest]: Pipeline.PullRequestRef[] = pulls;
      const repositories: string[] = pulls.map(({ repository }) => repository);

      await splitInto(
        [buildReportedPart({ repositories }), buildReportedPart({ waits_for: [1] })],
        'R1',
      );

      const first: Types.Ticket = await taskOf(1);
      const reviewing: Types.Ticket = await Pipeline.build(first, pulls);
      const waiting: Types.Ticket = await Pipeline.succeed(
        reviewing,
        'review',
        Pipeline.reviewResultOf(pulls),
      );

      await deliver(pullRequestEvent(merged, 'octocat'));
      await sweep();

      expect(waiting.gate?.kind).toBe('code_review');
      expect(await runsOf(2)).toEqual([]);
      await reachesEpic(OPEN);
      await deliver(pullRequestEvent(rest, 'octocat'));
      await reachesRuns(2, ['build:1']);
    });
  });

  describe('When pausing an epic', function () {
    it('should save the pause and take it away again', async function () {
      await Pipeline.addTask(epic, 1);

      const before: Types.Ticket = await Pipeline.getTicket(epic.id);
      const { status, data: paused }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        epic.id,
        { parts_paused: true },
        Pipeline.headers(),
      );

      const summary: Types.TicketSummary | undefined = await listed(epic);
      const { status: again, data: resumed }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        epic.id,
        { parts_paused: false },
        Pipeline.headers(),
      );

      expect({ status, body: paused }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...before, parts_paused: true, modified: expect.any(String) },
      });

      expect(summary?.parts_paused).toBe(true);
      expect({ status: again, body: resumed }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...before, parts_paused: false, modified: expect.any(String) },
      });
    });

    it('should refuse a ticket without tasks with 409, and save no other field', async function () {
      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        epic.id,
        { title: 'New title', parts_paused: true },
        Pipeline.headers(),
      );

      const read: Types.Ticket = await Pipeline.getTicket(epic.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Ticket '${epic.id}' has no parts; only an epic can be paused` },
      });

      expect(read).toEqual(epic);
    });

    it.each<{ name: string; close: (ticket: Types.Ticket) => Promise<void> }>([
      { name: 'cancelled', close: cancel },
      { name: 'done', close: finish },
    ])('should refuse a $name epic with 409', async function ({ name, close }) {
      await Pipeline.addTask(epic, 1);
      await close(epic);

      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        epic.id,
        { parts_paused: true },
        Pipeline.headers(),
      );

      const read: Types.Ticket = await Pipeline.getTicket(epic.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Ticket '${epic.id}' is ${name}; only its rank can change` },
      });

      expect(read.parts_paused).toBe(false);
    });

    it('should refuse a value that is no boolean with 400, and save nothing', async function () {
      await Pipeline.addTask(epic, 1);

      const before: Types.Ticket = await Pipeline.getTicket(epic.id);
      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        epic.id,
        { parts_paused: 'yes' },
        Pipeline.headers(),
      );

      const after: Types.Ticket = await Pipeline.getTicket(epic.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["body/parts_paused should be boolean"]' },
      });

      expect(after).toEqual(before);
    });
  });

  describe('When deleting a task', function () {
    // NOTE: which tasks a person starts, by number
    async function byHand(): Promise<number[]> {
      const { parts = [] }: Types.Ticket = await Pipeline.getTicket(epic.id);
      const marked: number[] = parts
        .filter(({ start_by_hand }) => start_by_hand)
        .map(({ number }) => number);

      return marked;
    }

    it.each<{ name: string; end?: (ticket: Types.Ticket) => Promise<void>; expected: number[] }>([
      { name: 'an unfinished', expected: [2] },
      { name: 'a cancelled', end: cancel, expected: [2] },
      { name: 'a done', end: finish, expected: [] },
    ])(
      'should let a person start $expected after the delete of $name task',
      async function ({ end, expected }) {
        const first: Types.Ticket = await Pipeline.addTask(epic, 1);

        await Pipeline.addTask(epic, 2, { waits_for: [first.key] });
        await Pipeline.addTask(epic, 3);
        await end?.(first);

        const { status }: AxiosResponse<unknown> = await Pipeline.deleteTicket(first);
        const marked: number[] = await byHand();

        expect(status).toBe(HttpStatusCodes.NO_CONTENT);
        expect(marked).toEqual(expected);
      },
    );

    it('should change no ticket outside the epic', async function () {
      const other: Types.Ticket = await Pipeline.createBacklogTicket('R1');
      const first: Types.Ticket = await Pipeline.addTask(epic, 1);
      const outside: Types.Ticket = await Pipeline.addTask(other, 1, { waits_for: [first.key] });

      await Pipeline.deleteTicket(first);

      const read: Types.Ticket = await Pipeline.getTicket(outside.id);

      expect(read).toEqual({ ...outside, waits_for: [] });
    });

    it('should mark no task that waited for an ordinary ticket', async function () {
      const ordinary: Types.Ticket = await Pipeline.createBacklogTicket('R1');

      await Pipeline.addTask(epic, 1, { waits_for: [ordinary.key] });
      await Pipeline.deleteTicket(ordinary);

      const marked: number[] = await byHand();

      expect(marked).toEqual([]);
    });

    it.each<{ name: string; isChild: boolean }>([
      { name: 'a task that waits for it', isChild: false },
      // NOTE: the delete itself then fails, after the mark, so this shows the mark is rolled back
      { name: 'a ticket whose parent it is', isChild: true },
    ])(
      'should answer 503 and change nothing while $name stays locked',
      async function ({ isChild }) {
        const first: Types.Ticket = await Pipeline.addTask(epic, 1);
        const second: Types.Ticket = await Pipeline.addTask(epic, 2, { waits_for: [first.key] });
        const child: Types.Ticket = await Pipeline.addTask(first, 1);
        const before: Types.Ticket = await Pipeline.getTicket(epic.id);
        const locked: Types.Ticket = isChild ? child : second;
        // NOTE: the lock is taken in the database directly: no API holds a ticket's lock
        const unlock: () => Promise<void> = await DB.lockTicket(locked.id);
        const { status, data: body }: AxiosResponse<unknown> = await Pipeline.deleteTicket(first);

        await unlock();

        const after: Types.Ticket = await Pipeline.getTicket(epic.id);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.SERVICE_UNAVAILABLE,
          body: { description: 'Service Unavailable' },
        });

        expect(after).toEqual(before);
      },
    );
  });
});
