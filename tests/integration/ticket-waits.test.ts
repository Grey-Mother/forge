import * as Types from '../../src/servers/tickets/tickets.types';
import HttpStatusCodes from 'http-status-codes';
import * as Pipeline from '../utils/pipeline';
import { tearDown } from '../utils/teardown';
import githubFake from '../utils/github';
import listener from '../utils/kafka';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import API from '../utils/api';

beforeAll(async function () {
  await githubFake.serve();
});

afterAll(async function () {
  await tearDown();
});

describe('Tickets that wait for others', function () {
  interface Links {
    waits_for: Types.LinkedTicket[];
    waited_for_by: Types.LinkedTicket[];
  }

  interface SelfLink {
    name: string;
    refOf: (ticket: Types.Ticket) => string;
  }

  // NOTE: longer than RUN_SWEEP_INTERVAL, so the running forge swept
  const SWEPT: number = 2_500;

  let headers: Record<string, string>;
  let first: Types.Ticket;
  let second: Types.Ticket;

  function linkOf({ id, key, title, station, status }: Types.Ticket): Types.LinkedTicket {
    const link: Types.LinkedTicket = { id, key, title, station, status };

    return link;
  }

  function linksOf({ waits_for, waited_for_by }: Types.TicketSummary): Links {
    const links: Links = { waits_for, waited_for_by };

    return links;
  }

  // NOTE: the warning about one ticket that is still in the backlog
  function refusalOf(ticket: Types.Ticket): Record<string, unknown> {
    const refusal: Record<string, unknown> = {
      description: `The ticket was not started, as it waits for others: ${ticket.key} is not started yet`,
      unfinished: [linkOf(ticket)],
    };

    return refusal;
  }

  beforeAll(async function () {
    // NOTE: no API shows the station.requested events, so they are read from the topic
    await listener.start();
  });

  afterAll(async function () {
    await listener.stop();
  });

  beforeEach(async function () {
    githubFake.reset();

    headers = Pipeline.headers();
    first = await Pipeline.createBacklogTicket('R1');
    second = await Pipeline.createBacklogTicket('R1');
  });

  describe('When setting what a ticket waits for', function () {
    it('should show the links on both sides, on the ticket and in the list, in key order', async function () {
      const refs: string[] = [second.id, first.key.toLowerCase(), first.id];
      const ticket: Types.Ticket = await Pipeline.createWaiting(refs);
      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const other: Types.Ticket = await Pipeline.getTicket(first.id);
      const { data: page }: AxiosResponse<Types.TicketList> = await API.listTickets(
        { user_id: ticket.user_id },
        headers,
      );

      const { data: otherPage }: AxiosResponse<Types.TicketList> = await API.listTickets(
        { user_id: first.user_id },
        headers,
      );

      const otherLinks: Links[] = otherPage.data.map(linksOf);
      const expected: Links = { waits_for: [linkOf(first), linkOf(second)], waited_for_by: [] };
      const expectedOther: Links = { waits_for: [], waited_for_by: [linkOf(ticket)] };

      expect(linksOf(ticket)).toEqual(expected);
      expect(stored).toEqual(ticket);
      expect(page.data).toEqual([Pipeline.summaryOf(ticket)]);
      expect(linksOf(other)).toEqual(expectedOther);
      expect(otherLinks).toEqual([expectedOther]);
    });

    it('should replace the whole list, and clear it with an empty one', async function () {
      const ticket: Types.Ticket = await Pipeline.createWaiting([first.key]);
      const { status, data: replaced }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { waits_for: [second.key] },
        headers,
      );

      const { status: clearedStatus, data: cleared }: AxiosResponse<Types.Ticket> =
        await API.updateTicket(ticket.id, { waits_for: [] }, headers);

      expect({ status, body: replaced }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...ticket, waits_for: [linkOf(second)], modified: expect.any(String) },
      });

      expect({ status: clearedStatus, body: cleared }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...ticket, waits_for: [], modified: expect.any(String) },
      });
    });

    it('should refuse a ticket that does not exist with 400, and save nothing', async function () {
      const missing: string = randomUUID();
      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        first.id,
        { title: 'New title', waits_for: [second.key, missing] },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(first.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `Ticket '${missing}' does not exist` },
      });

      expect(stored).toEqual(first);
    });

    it('should not create a ticket that waits for one that does not exist', async function () {
      const missing: string = 'GM-999999999';
      const { status, data: body }: AxiosResponse<unknown> = await API.createTicket(
        { ...Pipeline.ticketInput, waits_for: [missing] },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: `Ticket '${missing}' does not exist` },
      });
    });

    const selfLinks: SelfLink[] = [
      { name: 'key', refOf: ({ key }) => key },
      { name: 'id', refOf: ({ id }) => id },
    ];

    it.each(selfLinks)(
      'should refuse the ticket itself, by its $name, with 400 and save nothing',
      async function ({ refOf }) {
        const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
          first.id,
          { title: 'New title', waits_for: [refOf(first)] },
          headers,
        );

        const stored: Types.Ticket = await Pipeline.getTicket(first.id);

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description: 'A ticket cannot wait for itself' },
        });

        expect(stored).toEqual(first);
      },
    );

    it('should refuse more than 20 tickets with 400', async function () {
      const waits_for: string[] = Array.from({ length: 21 }, () => randomUUID());
      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        first.id,
        { waits_for },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: { description: '["body/waits_for should NOT have more than 20 items"]' },
      });
    });

    it('should refuse a change on a ticket that is not in the backlog with 409', async function () {
      const started: Types.Ticket = await Pipeline.createTicket('R1');
      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        started.id,
        { waits_for: [first.key] },
        headers,
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: {
          description: `Ticket '${started.id}' is in_progress; what it waits for can change only in the backlog`,
        },
      });
    });

    it('should lose a link when the ticket on either end is deleted', async function () {
      const ticket: Types.Ticket = await Pipeline.createWaiting([first.key, second.key]);

      await API.deleteTicketById(first.id, headers);

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      await API.deleteTicketById(ticket.id, headers);

      const other: Types.Ticket = await Pipeline.getTicket(second.id);

      expect(stored.waits_for).toEqual([linkOf(second)]);
      expect(other.waited_for_by).toEqual([]);
    });
  });

  describe('When starting a ticket that waits', function () {
    it('should start nothing and save nothing with 409, and start it with start_anyway', async function () {
      const ticket: Types.Ticket = await Pipeline.createWaiting([first.key]);
      const change: Types.UpdateTicketInput = { title: 'New title', status: 'in_progress' };
      const { status, data: body }: AxiosResponse<unknown> = await API.updateTicket(
        ticket.id,
        change,
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const events: Types.StationRequested[] = await listener.settled(ticket.id);
      const { status: startedStatus, data: started }: AxiosResponse<Types.Ticket> =
        await API.updateTicket(ticket.id, { ...change, start_anyway: true }, headers);

      const startedEvents: Types.StationRequested[] = await listener.waitFor(ticket.id, 1);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: refusalOf(first),
      });

      expect(stored).toEqual(ticket);
      expect(events).toEqual([]);
      expect({ status: startedStatus, body: started }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...Pipeline.startedOf(ticket, 'plan'), title: 'New title' },
      });

      expect(startedEvents).toHaveLength(1);
    });

    it('should judge a start by the links sent with it', async function () {
      const ticket: Types.Ticket = await Pipeline.createWaiting([first.key]);
      const refused: AxiosResponse<unknown> = await API.updateTicket(
        ticket.id,
        { waits_for: [second.key], status: 'in_progress' },
        headers,
      );

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { waits_for: [], status: 'in_progress' },
        headers,
      );

      expect({ status: refused.status, body: refused.data }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: refusalOf(second),
      });

      expect(stored).toEqual(ticket);
      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { ...Pipeline.startedOf(ticket, 'plan'), waits_for: [] },
      });
    });

    it('should not save a ticket created already started, unless with start_anyway', async function () {
      const input: Types.CreateTicketInput = {
        ...Pipeline.ticketInput,
        risk: { level: 'R1' },
        waits_for: [first.key],
      };

      const refused: AxiosResponse<unknown> = await API.createTicket(input, headers);
      const { data: page }: AxiosResponse<Types.TicketList> = await API.listTickets(
        { user_id: headers['x-user-id'] },
        headers,
      );

      const { status, data: started }: AxiosResponse<Types.Ticket> = await API.createTicket(
        { ...input, start_anyway: true },
        headers,
      );

      expect({ status: refused.status, body: refused.data }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: refusalOf(first),
      });

      expect(page.data).toEqual([]);
      expect({ status, body: started }).toEqual({
        status: HttpStatusCodes.CREATED,
        body: {
          ...Pipeline.startedOf(first, 'plan'),
          id: expect.any(String),
          key: expect.any(String),
          pipeline: { ...first.pipeline, id: expect.any(String) },
          user_id: headers['x-user-id'],
          created: expect.any(String),
          waits_for: [linkOf(first)],
        },
      });
    });

    it('should stay in the backlog once the other is done, and then start with no warning', async function () {
      const reviewed: Types.Ticket = await Pipeline.atCodeReview();
      const ticket: Types.Ticket = await Pipeline.createWaiting([reviewed.key]);
      const { id: gateId }: Types.OpenGate = Pipeline.openGateOf(reviewed);

      await API.decideGate(gateId, { status: 'approved' }, headers);

      const done: Types.Ticket = await Pipeline.getTicket(reviewed.id);
      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);
      const events: Types.StationRequested[] = await listener.settled(ticket.id);
      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        ticket.id,
        { status: 'in_progress' },
        headers,
      );

      expect(done.status).toBe('done');
      expect(stored).toEqual({ ...ticket, waits_for: [linkOf(done)] });
      expect(events).toEqual([]);
      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: Pipeline.startedOf(stored, 'plan'),
      });
    });

    it('should stay in the backlog after a sweep too, as only the tasks of an epic start by themselves', async function () {
      const done: Types.Ticket = await Pipeline.doneTicket();
      const ticket: Types.Ticket = await Pipeline.createWaiting([done.key]);

      await new Promise((resolve) => setTimeout(resolve, SWEPT));

      const stored: Types.Ticket = await Pipeline.getTicket(ticket.id);

      expect(stored).toEqual(ticket);
    });

    it('should try a failed ticket again with no warning', async function () {
      const input: Types.CreateTicketInput = {
        ...Pipeline.ticketInput,
        waits_for: [first.key],
        start_anyway: true,
      };

      const { data: started }: AxiosResponse<Types.Ticket> = await API.createTicket(input, headers);
      const retried: Types.Ticket = await Pipeline.fail(started, 'plan');
      const failed: Types.Ticket = await Pipeline.fail(retried, 'plan');
      const { status, data: again }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        failed.id,
        { status: 'in_progress' },
        headers,
      );

      expect(failed.status).toBe('failed');
      expect({ status, body: again }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...failed,
          status: 'in_progress',
          runs: [
            ...failed.runs,
            {
              id: expect.any(String),
              station: 'plan',
              status: 'requested',
              attempt: 3,
              created: expect.any(String),
            },
          ],
          modified: expect.any(String),
        },
      });
    });

    it('should start two tickets that wait for each other only with start_anyway', async function () {
      const start: Types.UpdateTicketInput = { status: 'in_progress' };

      await API.updateTicket(first.id, { waits_for: [second.key] }, headers);
      await API.updateTicket(second.id, { waits_for: [first.key] }, headers);

      const refusedFirst: AxiosResponse<unknown> = await API.updateTicket(first.id, start, headers);
      const refusedSecond: AxiosResponse<unknown> = await API.updateTicket(
        second.id,
        start,
        headers,
      );

      const { status, data: body }: AxiosResponse<Types.Ticket> = await API.updateTicket(
        first.id,
        { ...start, start_anyway: true },
        headers,
      );

      const { status: otherStatus, data: other }: AxiosResponse<Types.Ticket> =
        await API.updateTicket(second.id, { ...start, start_anyway: true }, headers);

      // NOTE: one after the other, as the shared cleanup deletes in parallel and two linked both ways could deadlock
      await API.deleteTicketById(first.id, headers);
      await API.deleteTicketById(second.id, headers);

      expect({ status: refusedFirst.status, body: refusedFirst.data }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: refusalOf(second),
      });

      expect({ status: refusedSecond.status, body: refusedSecond.data }).toEqual({
        status: HttpStatusCodes.CONFLICT,
        body: refusalOf(first),
      });

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...Pipeline.startedOf(first, 'plan'),
          waits_for: [linkOf(second)],
          waited_for_by: [linkOf(second)],
        },
      });

      expect({ status: otherStatus, body: other }).toEqual({
        status: HttpStatusCodes.OK,
        body: {
          ...Pipeline.startedOf(second, 'plan'),
          waits_for: [linkOf(body)],
          waited_for_by: [linkOf(body)],
        },
      });
    });
  });
});
