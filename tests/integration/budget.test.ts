import { StationRecord, Ticket } from '../../src/servers/tickets/tickets.types';
import { Database, Headers } from '../../src/helpers/constants';
import { Budget } from '../../src/servers/budget/budget.types';
import { buildTicketInput } from '../utils/builders';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import { AxiosResponse } from 'axios';
import { randomUUID } from 'crypto';
import API from '../utils/api';
import DB from '../utils/db';

afterAll(async function () {
  await tearDown();
});

// NOTE: the app under test sets no budget limit: one would hold every later test's requested runs until the month ends
describe('GET /v1/budget', function () {
  let headers: Record<string, string>;
  // NOTE: the budget's only header: the runner controller sends no X-User-Id
  let requestId: Record<string, string>;
  let before: Budget;

  // NOTE: the spend as the API answers it, a sum of numeric(12, 6) costs, so a float sum is rounded to that scale
  function plus(spent: number, cost: number): number {
    const fixed: string = (spent + cost).toFixed(Database.COST_USD.scale);
    const sum: number = Number(fixed);

    return sum;
  }

  // NOTE: a new ticket's plan run, ended with this cost
  async function endRun(cost: number): Promise<Ticket> {
    const { data: ticket }: AxiosResponse<Ticket> = await API.createTicket(
      buildTicketInput(),
      headers,
    );

    const [run]: StationRecord[] = ticket.stations;

    await API.reportRun(ticket.id, run.id, { status: 'succeeded', usage: { cost } });

    return ticket;
  }

  beforeEach(async function () {
    headers = { [Headers.X_REQUEST_ID]: randomUUID(), [Headers.X_USER_ID]: randomUUID() };
    requestId = { [Headers.X_REQUEST_ID]: randomUUID() };
    ({ data: before } = await API.getBudget(requestId));
  });

  describe('2xx', function () {
    it('should answer the UTC month, its spend and allowed true, with no limits', async function () {
      const { status, data: body }: AxiosResponse<Budget> = await API.getBudget(requestId);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { month: before.month, spent_usd: expect.any(Number), allowed: true },
      });
      expect(body.spent_usd).toBeGreaterThanOrEqual(0);
    });

    it('should add the cost of a run that finished this month', async function () {
      await endRun(1.25);

      const { status, data: body }: AxiosResponse<Budget> = await API.getBudget(requestId);
      const spent_usd: number = plus(before.spent_usd, 1.25);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { month: before.month, spent_usd, allowed: true },
      });
    });

    it('should keep counting the cost of a run whose ticket was deleted', async function () {
      const ticket: Ticket = await endRun(0.75);
      const deleted: AxiosResponse<unknown> = await API.deleteTicketById(ticket.id, headers);
      const { status, data: body }: AxiosResponse<Budget> = await API.getBudget(requestId);
      const spent_usd: number = plus(before.spent_usd, 0.75);

      expect(deleted.status).toBe(HttpStatusCodes.NO_CONTENT);
      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { month: before.month, spent_usd, allowed: true },
      });
    });

    // NOTE: `finished` is set in the database, as no API ends a run in another month
    it("should count a run that finished at the month's first millisecond, and not one that finished in the last millisecond of last month", async function () {
      const first: string = `${before.month}-01T00:00:00.000Z`;
      const start: number = Date.parse(first);
      const lastMonth: Ticket = await endRun(2);
      const firstMillisecond: Ticket = await endRun(0.5);
      const [lastMonthRun]: StationRecord[] = lastMonth.stations;
      const [firstMillisecondRun]: StationRecord[] = firstMillisecond.stations;
      const lastMillisecond: number = start - 1;

      await DB.setRunFinished(lastMonthRun.id, lastMillisecond);
      await DB.setRunFinished(firstMillisecondRun.id, start);

      const { status, data: body }: AxiosResponse<Budget> = await API.getBudget(requestId);
      const spent_usd: number = plus(before.spent_usd, 0.5);

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.OK,
        body: { month: before.month, spent_usd, allowed: true },
      });
    });
  });

  describe('4xx', function () {
    it('should answer a request without X-Request-Id with 400', async function () {
      const { status, data: body }: AxiosResponse<unknown> = await API.getBudget({});

      expect({ status, body }).toEqual({
        status: HttpStatusCodes.BAD_REQUEST,
        body: {
          description: `["headers should have required property '${Headers.X_REQUEST_ID}'"]`,
        },
      });
    });
  });
});
