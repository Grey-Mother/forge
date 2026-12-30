import { buildReportedParts, buildReportedPart } from '../utils/builders';
import * as Types from '../../src/servers/tickets/tickets.types';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import DB from '../utils/db';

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
      const waiting: Types.Ticket = await Pipeline.succeedOverCap(created, 'plan', {
        repositories,
        parts: buildReportedParts(2),
      });

      expect(waiting.gate?.kind).toBe('budget');
      expect(waiting).not.toHaveProperty('proposed_parts');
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
