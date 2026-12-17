import { RunResource, StationRecord, TicketList } from '../../src/servers/tickets/tickets.types';
import { CreateTicketInput, Ticket } from '../../src/servers/tickets/tickets.types';
import { RunRow } from '../../src/integrations/postgres/postgres.types';
import { Headers } from '../../src/helpers/constants';
import { buildTicketInput } from '../utils/builders';
import { deleteTickets } from '../utils/teardown';
import HttpStatusCodes from 'http-status-codes';
import { randomUUID as uuid } from 'crypto';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import DB from '../utils/db';

afterAll(async function () {
  await deleteTickets();
  await DB.close();
});

describe('The cost of runs, through PATCH and GET /v1/tickets/:id/runs/:run_id', function () {
  const usage: Record<string, unknown> = {
    model: 'claude-opus-5-5',
    steps: 12,
    input_tokens: 120_000,
    output_tokens: 4_000,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost: 1.25,
    errors: 0,
  };

  // NOTE: the usage forge stores and answers: the report's fields that fit, under the same names
  const storedUsage: Record<string, unknown> = {
    model: 'claude-opus-5-5',
    input_tokens: 120_000,
    output_tokens: 4_000,
    reasoning_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost: 1.25,
  };

  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let ticket: Ticket;
  let run: StationRecord;

  async function getTicket(): Promise<Ticket> {
    const { data }: AxiosResponse<Ticket> = await API.getTicketById(ticket.id, headers);

    return data;
  }

  // NOTE: the ticket as the list shows it, found by its owner, who has only this ticket
  async function listTicket(): Promise<TicketList['data']> {
    const { user_id }: Ticket = ticket;
    const { data }: AxiosResponse<TicketList> = await API.listTickets({ user_id }, headers);

    return data.data;
  }

  function summaryOf(shown: Ticket): Omit<Ticket, 'stations' | 'gates' | 'artifacts'> {
    const { stations: _stations, gates: _gates, artifacts: _artifacts, ...summary }: Ticket = shown;

    return summary;
  }

  // NOTE: the plan run of a ticket that just failed its first one
  function retryOf(after: Ticket): StationRecord {
    const [, retry]: StationRecord[] = after.stations;

    return retry;
  }

  // NOTE: the whole Run a report or a read answers, with the times forge sets matched by type
  function runOf(
    record: StationRecord,
    fields: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const expected: Record<string, unknown> = {
      ...record,
      ticket_id: ticket.id,
      created: expect.any(String),
      modified: expect.any(String),
      ...fields,
    };

    return expected;
  }

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.stations;
  });

  describe('2xx', function () {
    it('should show a new ticket with cost_usd 0 and its run without one', async function () {
      const { status, data: body }: AxiosResponse<RunResource> = await API.getRun(
        ticket.id,
        run.id,
      );

      expect({ cost_usd: ticket.cost_usd, record: run }).toEqual({
        cost_usd: 0,
        record: { id: run.id, name: 'plan', status: 'requested', attempt: 1 },
      });
      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: runOf(run) });
    });

    it('should answer a succeeded run with usage.cost 1.25 with cost_usd 1.25 and its usage, and show it on the ticket and the list', async function () {
      const reported: AxiosResponse<RunResource> = await API.reportRun(ticket.id, run.id, {
        status: 'succeeded',
        summary: 'Planned the change.',
        usage,
      });

      const read: AxiosResponse<RunResource> = await API.getRun(ticket.id, run.id);
      const after: Ticket = await getTicket();
      const [listed]: TicketList['data'] = await listTicket();

      const expected: Record<string, unknown> = runOf(run, {
        status: 'succeeded',
        summary: 'Planned the change.',
        cost_usd: 1.25,
        usage: storedUsage,
        finished: expect.any(String),
      });

      expect({ status: reported.status, body: reported.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: expected,
      });
      expect({ status: read.status, body: read.data }).toEqual({
        status: HttpStatusCodes.OK,
        body: reported.data,
      });
      expect({ cost_usd: after.cost_usd, stations: after.stations }).toEqual({
        cost_usd: 1.25,
        stations: [{ ...run, status: 'succeeded', cost_usd: 1.25 }],
      });
      expect(listed).toEqual(summaryOf(after));
    });

    it('should add up two runs, a failed one included', async function () {
      await API.reportRun(ticket.id, run.id, {
        status: 'failed',
        error: 'The agent stopped',
        usage: { cost: 0.5 },
      });

      const failed: Ticket = await getTicket();
      const retry: StationRecord = retryOf(failed);

      await API.reportRun(ticket.id, retry.id, { status: 'succeeded', usage: { cost: 0.75 } });

      const after: Ticket = await getTicket();
      const [listed]: TicketList['data'] = await listTicket();

      expect({ cost_usd: after.cost_usd, stations: after.stations }).toEqual({
        cost_usd: 1.25,
        stations: [
          { ...run, status: 'failed', cost_usd: 0.5 },
          { ...retry, status: 'succeeded', cost_usd: 0.75 },
        ],
      });
      expect(listed).toEqual(summaryOf(after));
    });

    it('should add nothing for a run without usage', async function () {
      await API.reportRun(ticket.id, run.id, {
        status: 'failed',
        error: 'The agent stopped',
        usage: { cost: 0.5 },
      });

      const failed: Ticket = await getTicket();
      const retry: StationRecord = retryOf(failed);
      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        retry.id,
        { status: 'succeeded' },
      );

      const after: Ticket = await getTicket();

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(retry, { status: 'succeeded', finished: expect.any(String) }),
      });
      expect({ cost_usd: after.cost_usd, stations: after.stations }).toEqual({
        cost_usd: 0.5,
        stations: [
          { ...run, status: 'failed', cost_usd: 0.5 },
          { ...retry, status: 'succeeded' },
        ],
      });
    });

    it('should change nothing for a repeated report, even with another cost', async function () {
      const { data: first }: AxiosResponse<RunResource> = await API.reportRun(ticket.id, run.id, {
        status: 'succeeded',
        usage,
      });

      const before: Ticket = await getTicket();

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        { status: 'succeeded', usage: { ...usage, cost: 9 } },
      );

      const after: Ticket = await getTicket();

      expect({ status, body }).toEqual({ status: HttpStatusCodes.OK, body: first });
      expect(after).toEqual(before);
    });

    // NOTE: the run is ended first, so the late report's usage fills a run that has none
    it('should keep the usage of a report on a run that already ended without one', async function () {
      await API.reportRun(ticket.id, run.id, { status: 'failed', error: 'crashed' });

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        { status: 'succeeded', usage },
      );

      const after: Ticket = await getTicket();

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(run, {
          status: 'failed',
          error: 'crashed',
          cost_usd: 1.25,
          usage: storedUsage,
          finished: expect.any(String),
        }),
      });
      expect(after.cost_usd).toBe(1.25);
    });

    it('should answer the first job_name a run reports, and keep it', async function () {
      const running: AxiosResponse<RunResource> = await API.reportRun(ticket.id, run.id, {
        status: 'running',
        job_name: 'a',
      });

      const ended: AxiosResponse<RunResource> = await API.reportRun(ticket.id, run.id, {
        status: 'succeeded',
        job_name: 'b',
      });

      const answered: Record<string, unknown>[] = [running, ended].map(
        ({ status, data: body }) => ({ status, body }),
      );

      expect(answered).toEqual([
        {
          status: HttpStatusCodes.OK,
          body: runOf(run, { status: 'running', job_name: 'a', started: expect.any(String) }),
        },
        {
          status: HttpStatusCodes.OK,
          body: runOf(run, {
            status: 'succeeded',
            job_name: 'a',
            started: expect.any(String),
            finished: expect.any(String),
          }),
        },
      ]);
    });

    it('should keep the job_name of a repeated running report', async function () {
      await API.reportRun(ticket.id, run.id, { status: 'running' });

      const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
        ticket.id,
        run.id,
        { status: 'running', job_name: 'a' },
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: runOf(run, { status: 'running', job_name: 'a', started: expect.any(String) }),
      });
    });

    // NOTE: deleting the runs row is how the previous version's runs look, as only it skips the row
    describe('a run the previous version of forge wrote', function () {
      it('should give it its runs row and its cost on its first report', async function () {
        await DB.deleteRunRow(run.id);

        const reported: AxiosResponse<RunResource> = await API.reportRun(ticket.id, run.id, {
          status: 'succeeded',
          job_name: 'agent-1',
          usage,
        });

        const read: AxiosResponse<RunResource> = await API.getRun(ticket.id, run.id);

        expect({ status: reported.status, body: reported.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: runOf(run, {
            status: 'succeeded',
            job_name: 'agent-1',
            cost_usd: 1.25,
            usage: storedUsage,
            finished: expect.any(String),
          }),
        });
        expect({ status: read.status, body: read.data }).toEqual({
          status: HttpStatusCodes.OK,
          body: reported.data,
        });
      });

      it('should finish a run it ended when its station ended', async function () {
        const { data: failed }: AxiosResponse<RunResource> = await API.reportRun(
          ticket.id,
          run.id,
          { status: 'failed', error: 'crashed' },
        );

        await DB.deleteRunRow(run.id);
        await API.reportRun(ticket.id, run.id, { status: 'succeeded', usage });

        const { status, data: body }: AxiosResponse<RunResource> = await API.getRun(
          ticket.id,
          run.id,
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: runOf(run, {
            status: 'failed',
            error: 'crashed',
            cost_usd: 1.25,
            usage: storedUsage,
            finished: failed.modified,
            modified: failed.modified,
          }),
        });
      });

      it('should keep when a run it started began, once a report ends it', async function () {
        const { data: running }: AxiosResponse<RunResource> = await API.reportRun(
          ticket.id,
          run.id,
          { status: 'running' },
        );

        await DB.deleteRunRow(run.id);

        const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
          ticket.id,
          run.id,
          { status: 'succeeded', usage },
        );

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.OK,
          body: runOf(run, {
            status: 'succeeded',
            cost_usd: 1.25,
            usage: storedUsage,
            started: running.modified,
            finished: body.modified,
          }),
        });
      });
    });

    describe('a usage field that does not fit', function () {
      it.each([
        { name: 'a negative cost', sent: { cost: -1 }, stored: undefined },
        { name: 'a cost of a million or more', sent: { cost: 1_000_000 }, stored: undefined },
        { name: 'a cost too large for its column', sent: { cost: 1e9 }, stored: undefined },
        { name: 'a cost that is not a number', sent: { cost: '1.25' }, stored: undefined },
        {
          name: 'a model over 200 characters',
          sent: { model: 'm'.repeat(201), cost: 1 },
          stored: { cost: 1 },
        },
        {
          name: 'a token count that is not an integer',
          sent: { input_tokens: 1.5, cost: 0.5 },
          stored: { cost: 0.5 },
        },
        { name: 'a usage that is not an object', sent: 'lots', stored: undefined },
      ])(
        'should skip $name, end the run and keep the fields that fit',
        async function ({ sent, stored }) {
          const { status, data: body }: AxiosResponse<RunResource> = await API.reportRun(
            ticket.id,
            run.id,
            { status: 'succeeded', usage: sent },
          );

          const after: Ticket = await getTicket();
          const cost: number | undefined = stored?.cost;

          expect({ status, body }).toEqual({
            status: HttpStatusCodes.OK,
            body: runOf(run, {
              status: 'succeeded',
              ...(stored && { cost_usd: cost, usage: stored }),
              finished: expect.any(String),
            }),
          });
          expect({ cost_usd: after.cost_usd, stations: after.stations }).toEqual({
            cost_usd: cost ?? 0,
            stations: [{ ...run, status: 'succeeded', ...(stored && { cost_usd: cost }) }],
          });
        },
      );
    });
  });

  describe('4xx', function () {
    it.each([
      {
        name: 'a job_name over 253 characters',
        report: { status: 'running', job_name: 'j'.repeat(254) },
        description: '["body/job_name should NOT be longer than 253 characters"]',
      },
      {
        name: 'usage on a running report',
        report: { status: 'running', usage },
        description: 'A running report cannot have usage',
      },
    ])(
      'should reject $name with 400 and keep the run open',
      async function ({ report, description }) {
        const { status, data: body }: AxiosResponse<unknown> = await API.reportRun(
          ticket.id,
          run.id,
          report,
        );

        const after: Ticket = await getTicket();

        expect({ status, body }).toEqual({
          status: HttpStatusCodes.BAD_REQUEST,
          body: { description },
        });
        expect(after).toEqual(ticket);
      },
    );

    it('should answer a read without X-Request-Id with 400', async function () {
      const { status, data: body }: AxiosResponse<unknown> = await API.getRun(
        ticket.id,
        run.id,
        {},
      );

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });

    it('should answer a read of a ticket that does not exist with 404', async function () {
      const missing: string = uuid();

      const { status, data: body }: AxiosResponse<unknown> = await API.getRun(missing, run.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Ticket '${missing}' does not exist` },
      });
    });

    it('should answer a read of a run of another ticket with 404', async function () {
      const { data: other }: AxiosResponse<Ticket> = await API.createTicket(ticketInput, headers);

      const { status, data: body }: AxiosResponse<unknown> = await API.getRun(other.id, run.id);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.NOT_FOUND,
        body: { description: `Run '${run.id}' does not exist` },
      });
    });
  });
});

describe('DELETE /v1/tickets/:id with an open run', function () {
  let headers: Record<string, string>;
  let ticketInput: CreateTicketInput;
  let ticket: Ticket;
  let run: StationRecord;

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: uuid(), [Headers.X_USER_ID]: uuid() };
    ticketInput = buildTicketInput();
    ({ data: ticket } = await API.createTicket(ticketInput, headers));
    [run] = ticket.stations;
  });

  // NOTE: the run's row is read from the database, as no API reads the runs of a deleted ticket
  it('should keep its runs rows, unlinked with their ticket key, and end the open one failed', async function () {
    const deleted: AxiosResponse<unknown> = await API.deleteTicketById(ticket.id, headers);
    const reported: AxiosResponse<unknown> = await API.reportRun(ticket.id, run.id, {
      status: 'succeeded',
    });

    const row: RunRow = await DB.getRunRow(run.id);

    expect({ status: deleted.status, body: deleted.data }).toEqual({
      status: HttpStatusCodes.NO_CONTENT,
      body: '',
    });
    expect({ status: reported.status, body: reported.data }).toEqual({
      status: HttpStatusCodes.NOT_FOUND,
      body: { description: `Ticket '${ticket.id}' does not exist` },
    });
    expect(row).toEqual({
      id: run.id,
      ticket_id: null,
      ticket_key: ticket.key,
      name: run.name,
      attempt: run.attempt,
      status: 'failed',
      job_name: null,
      model: null,
      input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      cost_usd: null,
      started: null,
      finished: expect.any(Number),
      created: expect.any(Number),
    });
  });

  // NOTE: the previous version of forge ends a run without its runs row, which only the database can stage
  it('should keep the status and end of a run its station ended, though its runs row was left open', async function () {
    const { data: ended }: AxiosResponse<RunResource> = await API.reportRun(ticket.id, run.id, {
      status: 'succeeded',
    });

    await DB.reopenRunRow(run.id);

    const deleted: AxiosResponse<unknown> = await API.deleteTicketById(ticket.id, headers);

    const row: RunRow = await DB.getRunRow(run.id);
    const modified: number = Date.parse(ended.modified);

    expect({ status: deleted.status, body: deleted.data }).toEqual({
      status: HttpStatusCodes.NO_CONTENT,
      body: '',
    });
    expect(row).toEqual({
      id: run.id,
      ticket_id: null,
      ticket_key: ticket.key,
      name: run.name,
      attempt: run.attempt,
      status: 'succeeded',
      job_name: null,
      model: null,
      input_tokens: null,
      output_tokens: null,
      reasoning_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      cost_usd: null,
      started: null,
      finished: modified,
      created: expect.any(Number),
    });
  });
});
