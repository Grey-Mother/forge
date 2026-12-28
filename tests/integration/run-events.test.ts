import { RunSummary, RunResource } from '../../src/servers/tickets/tickets.types';
import { RunEventList, RunEvent } from '../../src/servers/tickets/tickets.types';
import { Ticket } from '../../src/servers/tickets/tickets.types';
import { createTicket, succeed, fail } from '../utils/pipeline';
import { Runs, Time } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import API from '../utils/api';
import DB from '../utils/db';
import { vi } from 'vitest';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('The events of a run', function () {
  interface Answer {
    status: number;
    body: unknown;
  }

  // NOTE: the running forge's setting, read from the same .env
  const keptDays: number = Number(process.env.RUN_EVENTS_TTL_DAYS);
  const saved: Answer = { status: HttpStatusCodes.NO_CONTENT, body: '' };
  let ticket: Ticket;
  let run: RunSummary;

  function answerOf({ status, data: body }: AxiosResponse): Answer {
    const answer: Answer = { status, body };

    return answer;
  }

  function buildEvent(seq: number, overrides: Partial<RunEvent> = {}): RunEvent {
    const event: RunEvent = {
      seq,
      time: new Date(Date.now() - Time.MINUTE_MS).toISOString(),
      type: 'step',
      text: `Step ${seq}`,
      ...overrides,
    };

    return event;
  }

  function buildEvents(first: number, count: number): RunEvent[] {
    const events: RunEvent[] = Array.from({ length: count }, (_, index) =>
      buildEvent(first + index),
    );

    return events;
  }

  function listOf(data: RunEvent[], has_events: boolean = true): Answer {
    const body: RunEventList = { data, has_events, kept_days: keptDays };
    const answer: Answer = { status: HttpStatusCodes.OK, body };

    return answer;
  }

  async function send(events: unknown[]): Promise<Answer> {
    const response: AxiosResponse = await API.sendRunEvents(ticket.id, run.id, { events });
    const answer: Answer = answerOf(response);

    return answer;
  }

  async function read(after?: number): Promise<Answer> {
    const response: AxiosResponse = await API.getRunEvents(ticket.id, run.id, { after });
    const answer: Answer = answerOf(response);

    return answer;
  }

  beforeEach(async function () {
    ticket = await createTicket('R1');
    [run] = ticket.runs;
  });

  describe('POST /v1/tickets/:id/runs/:run_id/events', function () {
    it('should save the events of a run, whatever their order in the batch', async function () {
      const step: RunEvent = buildEvent(1);
      const tool: RunEvent = buildEvent(2, { type: 'tool', text: 'read src/helpers/env.ts' });
      const error: RunEvent = buildEvent(3, { type: 'error', text: 'shell pnpm test (failed)' });

      expect(await send([tool, step, error])).toEqual(saved);
      expect(await read()).toEqual(listOf([step, tool, error]));
    });

    it('should save an event once, as it first came, when batches repeat it', async function () {
      const events: RunEvent[] = buildEvents(1, 3);
      const changed: RunEvent = { ...events[1], text: 'Something else' };

      expect(await send(events)).toEqual(saved);
      expect(await send(events)).toEqual(saved);
      expect(await send([changed])).toEqual(saved);
      expect(await read()).toEqual(listOf(events));
    });

    it('should save two overlapping batches that come at once', async function () {
      const events: RunEvent[] = buildEvents(1, 6);
      const batches: RunEvent[][] = [events.slice(0, 4), events.slice(2)];
      const answers: Answer[] = await Promise.all(batches.map(send));

      expect(answers).toEqual([saved, saved]);
      expect(await read()).toEqual(listOf(events));
    });

    it('should save a batch while another transaction holds the ticket', async function () {
      const events: RunEvent[] = buildEvents(1, 1);
      // NOTE: no API call holds a ticket's lock for as long as the test needs
      const unlock: () => Promise<void> = await DB.lockTicket(ticket.id);

      try {
        expect(await send(events)).toEqual(saved);
      } finally {
        await unlock();
      }

      expect(await read()).toEqual(listOf(events));
    });

    it('should take the largest batch, the last seq and the longest text', async function () {
      const events: RunEvent[] = buildEvents(4_501, 500).map((event) => ({
        ...event,
        text: 'a'.repeat(300),
      }));

      expect(await send(events)).toEqual(saved);
      expect(await read()).toEqual(listOf(events));
    });

    it("should store a time ahead of forge's clock as now", async function () {
      const before: number = Date.now();
      const ahead: string = new Date(before + Time.DAY_MS).toISOString();

      await send([buildEvent(1, { time: ahead })]);

      const { data }: AxiosResponse<RunEventList> = await API.getRunEvents(ticket.id, run.id);
      const stored: number = Date.parse(data.data[0].time);

      expect(stored).toBeGreaterThanOrEqual(before - Time.MINUTE_MS);
      expect(stored).toBeLessThanOrEqual(before + Time.MINUTE_MS);
    });

    it('should drop U+0000 from a text', async function () {
      const event: RunEvent = buildEvent(1, { text: 'shell \u0000ls' });

      expect(await send([event])).toEqual(saved);
      expect(await read()).toEqual(listOf([{ ...event, text: 'shell ls' }]));
    });

    it('should leave the run as it is', async function () {
      const before: AxiosResponse<RunResource> = await API.getRun(ticket.id, run.id);

      await send(buildEvents(1, 1));

      const after: AxiosResponse<RunResource> = await API.getRun(ticket.id, run.id);

      expect(answerOf(after)).toEqual(answerOf(before));
    });

    it('should save a batch that comes right after the run ended', async function () {
      const events: RunEvent[] = buildEvents(1, 1);

      await API.reportRun(ticket.id, run.id, { status: 'failed', error: 'The agent stopped' });

      expect(await send(events)).toEqual(saved);
      expect(await read()).toEqual(listOf(events));
    });

    it('should refuse with 409 a run that ended over 5 minutes ago, and save nothing', async function () {
      await API.reportRun(ticket.id, run.id, { status: 'failed', error: 'The agent stopped' });
      // NOTE: no API moves the time a run ended
      await DB.setRunFinished(run.id, Date.now() - Runs.EVENTS_GRACE_MS - Time.MINUTE_MS);

      expect(await send(buildEvents(1, 1))).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: { description: `Run '${run.id}' ended too long ago to take events` },
      });
      expect(await read()).toEqual(listOf([], false));
    });

    it.each([
      {
        name: 'a seq of 0',
        build: (): unknown[] => [buildEvent(0)],
        problem: 'body/events[0].seq should be >= 1',
      },
      {
        name: 'a seq over 5000',
        build: (): unknown[] => [buildEvent(5_001)],
        problem: 'body/events[0].seq should be <= 5000',
      },
      {
        name: 'more than 500 events',
        build: (): unknown[] => buildEvents(1, 501),
        problem: 'body/events should NOT have more than 500 items',
      },
      {
        name: 'no events',
        build: (): unknown[] => [],
        problem: 'body/events should NOT have fewer than 1 items',
      },
      {
        name: 'a text of 301 characters',
        build: (): unknown[] => [buildEvent(1, { text: 'a'.repeat(301) })],
        problem: 'body/events[0].text should NOT be longer than 300 characters',
      },
      {
        name: 'an empty text',
        build: (): unknown[] => [buildEvent(1, { text: '' })],
        problem: 'body/events[0].text should NOT be shorter than 1 characters',
      },
      {
        name: 'an unknown type',
        build: (): unknown[] => [{ ...buildEvent(1), type: 'thinking' }],
        problem:
          'body/events[0].type should be equal to one of the allowed values [step,tool,error]',
      },
      {
        name: 'a time that is no date-time',
        build: (): unknown[] => [buildEvent(1, { time: 'yesterday' })],
        problem: 'body/events[0].time should match format "date-time"',
      },
      {
        name: 'no text',
        build: (): unknown[] => [buildEvent(1, { text: undefined })],
        problem: "body/events[0] should have required property 'text'",
      },
      {
        name: 'a field the contract does not have',
        build: (): unknown[] => [{ ...buildEvent(1), output: 'secret' }],
        problem: "body/events[0] should NOT have additional properties 'output'",
      },
    ])('should refuse $name with 400, and save nothing', async function ({ build, problem }) {
      expect(await send(build())).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: JSON.stringify([problem]) },
      });
      expect(await read()).toEqual(listOf([], false));
    });
  });

  describe('GET /v1/tickets/:id/runs/:run_id/events', function () {
    it('should answer a run that never sent one', async function () {
      expect(await read()).toEqual(listOf([], false));
    });

    it('should answer only the events after a seq', async function () {
      const events: RunEvent[] = buildEvents(1, 4);

      await send(events);

      expect(await read(2)).toEqual(listOf(events.slice(2)));
      expect(await read(4)).toEqual(listOf([]));
    });

    it.each([
      { name: 'below 0', after: -1, problem: 'query/after should be >= 0' },
      { name: 'that is no number', after: 'x', problem: 'query/after should be integer' },
    ])('should refuse an after $name with 400', async function ({ after, problem }) {
      const response: AxiosResponse = await API.getRunEvents(ticket.id, run.id, { after });

      expect(answerOf(response)).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: JSON.stringify([problem]) },
      });
    });
  });

  describe("When the run is not the ticket's", function () {
    async function expectNotFound(ticketId: string, runId: string): Promise<void> {
      const events: RunEvent[] = buildEvents(1, 1);
      const sent: AxiosResponse = await API.sendRunEvents(ticketId, runId, { events });
      const listed: AxiosResponse = await API.getRunEvents(ticketId, runId);
      const missing: Answer = {
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${runId}' does not exist` },
      };

      expect([sent, listed].map(answerOf)).toEqual([missing, missing]);
    }

    it('should answer 404 for a run nobody has', async function () {
      await expectNotFound(ticket.id, randomUUID());
    });

    it('should answer 404 for a ticket nobody has', async function () {
      await expectNotFound(randomUUID(), run.id);
    });

    it('should answer 404 for the run of another ticket, and save nothing', async function () {
      const other: Ticket = await createTicket('R1');

      await expectNotFound(other.id, run.id);

      expect(await read()).toEqual(listOf([], false));
    });
  });

  describe('When the sweep finds old events', function () {
    // NOTE: long enough for the running app's own sweep to have run a few times
    const waiting: object = { timeout: 20_000, interval: 200 };

    // NOTE: one event past its days, and one with an hour left
    function buildOldAndNew(): RunEvent[] {
      const hour: number = Time.HOUR_MINUTES * Time.MINUTE_MS;
      const cutoff: number = Date.now() - keptDays * Time.DAY_MS;
      const events: RunEvent[] = [
        buildEvent(1, { time: new Date(cutoff - hour).toISOString() }),
        buildEvent(2, { time: new Date(cutoff + hour).toISOString() }),
      ];

      return events;
    }

    it.each([
      {
        name: 'a running run',
        move: async (): Promise<void> => {
          await API.reportRun(ticket.id, run.id, { status: 'running' });
        },
      },
      { name: 'a succeeded run', move: (): Promise<Ticket> => succeed(ticket, 'plan') },
      { name: 'a failed run', move: (): Promise<Ticket> => fail(ticket, 'plan') },
    ])('should delete those of $name and keep the newer ones', async function ({ move }) {
      const [old, recent]: RunEvent[] = buildOldAndNew();

      await move();
      await send([old, recent]);

      await vi.waitFor(async () => {
        expect(await read()).toEqual(listOf([recent]));
      }, waiting);
    });

    it('should still say that the run had events once all are deleted', async function () {
      const [old]: RunEvent[] = buildOldAndNew();

      await send([old]);

      await vi.waitFor(async () => {
        expect(await read()).toEqual(listOf([]));
      }, waiting);
    });
  });

  it('should be deleted with the row of their run', async function () {
    await send(buildEvents(1, 2));
    await API.deleteTicketById(ticket.id, { 'x-request-id': randomUUID() });

    // NOTE: no API deletes a run, or reads the events of a deleted ticket
    expect(await DB.countRunEvents(run.id)).toBe(2);

    await DB.deleteRuns([ticket.key]);

    expect(await DB.countRunEvents(run.id)).toBe(0);
  });
});
