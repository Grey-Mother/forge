import { doneTicket, headers, succeedWithCost } from '../utils/pipeline';
import { RunSummary, Ticket } from '../../src/servers/tickets/tickets.types';
import { Stats } from '../../src/servers/stats/stats.types';
import { RunReasons } from '../../src/helpers/constants';
import HttpStatusCodes from 'http-status-codes';
import { tearDown } from '../utils/teardown';
import githubFake from '../utils/github';
import { AxiosResponse } from 'axios';
import API from '../utils/api';
import db from '../utils/db';

afterAll(async function () {
  await tearDown();
});

describe('GET /v1/stats', function () {
  const COST: number = 1.25;
  const MINUTE_MS: number = 60_000;
  const HOUR_MS: number = 60 * MINUTE_MS;
  const DAY_MS: number = 24 * HOUR_MS;
  const PLAN_MS: number = 2 * HOUR_MS;
  const WAIT_MS: number = 3 * HOUR_MS;

  // NOTE: every run of the ticket worked for an hour
  async function workFor({ runs }: Ticket): Promise<void> {
    for (const { id } of runs) await db.setRunTimes(id, { started: 0, finished: HOUR_MS });
  }

  beforeAll(async function () {
    await githubFake.serve();
  });

  afterAll(async function () {
    await githubFake.stop();
  });

  it('should add the cost of a run that finished today to the last of 14 days', async function () {
    const { data: before }: AxiosResponse<Stats> = await API.getStats(headers());

    await succeedWithCost(COST);

    const { status, data: body }: AxiosResponse<Stats> = await API.getStats(headers());

    expect(status).toBe(HttpStatusCodes.OK);
    expect(body.spend).toHaveLength(14);
    // NOTE: other test files run at the same time and may add costs of their own
    expect(body.spend[13].cost_usd).toBeGreaterThanOrEqual(before.spend[13].cost_usd + COST);
  });

  it('should time the stations of tickets shipped in the last 14 days, and of no other', async function () {
    const { data: before }: AxiosResponse<Stats> = await API.getStats(headers());
    const [shipped, old, open]: Ticket[] = [
      await doneTicket(),
      await doneTicket(),
      await succeedWithCost(COST),
    ];

    for (const ticket of [shipped, old, open]) await workFor(ticket);

    const [planned, built]: RunSummary[] = shipped.runs;

    await db.setRunTimes(planned.id, { started: 0, finished: PLAN_MS });
    await db.setRunTimes(built.id, { started: 0, finished: DAY_MS, reason: RunReasons.TIMEOUT });
    await db.setGateWaits(shipped.id, WAIT_MS);
    await db.backdateTicket(old.id, 15 * DAY_MS);

    const { data: body }: AxiosResponse<Stats> = await API.getStats(headers());

    // NOTE: averages are rounded, so a sum may be off by a millisecond for each ticket
    const added = (index: number, field: 'agent_ms' | 'person_ms'): number =>
      Math.round(
        (body.stations[index][field] * body.shipped -
          before.stations[index][field] * before.shipped) /
          MINUTE_MS,
      );

    expect(body.shipped).toBe(before.shipped + 1);
    expect(body.stations.map(({ station }) => station)).toEqual(['plan', 'build', 'review']);
    expect([0, 1, 2].map((index) => added(index, 'agent_ms'))).toEqual([120, 0, 60]);
    expect([0, 1, 2].map((index) => added(index, 'person_ms'))).toEqual([0, 0, 180]);
  });

  it('should answer a request without X-Request-Id with 400', async function () {
    const { status }: AxiosResponse<unknown> = await API.getStats({});

    expect(status).toBe(HttpStatusCodes.BAD_REQUEST);
  });
});
