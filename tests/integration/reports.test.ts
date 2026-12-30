import { DailyReportRow } from '../../src/integrations/postgres/postgres.types';
import { ReportsService } from '../../src/servers/reports/reports.service';
import { SlackClient } from '../../src/integrations/slack/slack.client';
import { SlackBlock } from '../../src/integrations/slack/slack.types';
import { ReportedDay, ReportsDatabase } from '../utils/reports';
import { AxiosError } from 'axios';
import { Mocked, vi } from 'vitest';

// NOTE: every day from midnight on, in UTC; the schedule has its own unit tests
vi.mock('../../src/helpers/env', async function (importOriginal) {
  const { env }: { env: object } = await importOriginal();

  return {
    env: {
      ...env,
      DAILY_REPORT_DAYS: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'],
      DAILY_REPORT_TIME: '00:00',
      DAILY_REPORT_TIME_ZONE: 'UTC',
      PUBLIC_URL: '',
    },
  };
});

// NOTE: not through the API: no call makes a report, and two pods must tick at the same moment
describe('The daily report', function () {
  const DAY: number = 86_400_000;
  const NOW: number = Date.parse('2026-12-30T15:00:00Z');
  // NOTE: the end of the report made at NOW
  const UNTIL: number = NOW - 120_000;
  const TODAY: string = '2026-12-30';
  const database: ReportsDatabase = new ReportsDatabase();
  const slack: Mocked<Pick<SlackClient, 'post'>> = { post: vi.fn<SlackClient['post']>() };

  // NOTE: one tick of a pod that just started
  async function tick(): Promise<void> {
    const service: ReportsService = database.buildService(slack);

    await service['tick'](slack as unknown as SlackClient);
  }

  function textsOf(): string[] {
    const texts: string[] = slack.post.mock.calls.map(([, blocks = []]: [string, SlackBlock[]?]) =>
      blocks.map((block) => block.text.text).join('\n'),
    );

    return texts;
  }

  // NOTE: the tickets each report listed as merged
  function mergedKeys(): string[][] {
    const keys: string[][] = textsOf().map((text) =>
      [...text.matchAll(/• (GM-\d+) .*\n {4}\[/g)].map(([, key]) => key),
    );

    return keys;
  }

  async function statuses(): Promise<Pick<DailyReportRow, 'day' | 'status'>[]> {
    const rows: DailyReportRow[] = await database.listDays();
    const days: Pick<DailyReportRow, 'day' | 'status'>[] = rows.map(({ day, status }) => ({
      day,
      status,
    }));

    return days;
  }

  beforeAll(async function () {
    await database.create();
  });

  beforeEach(async function () {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    slack.post.mockReset();
    slack.post.mockResolvedValue({ channel: 'deploys' });
    await database.clear();
  });

  afterEach(function () {
    vi.useRealTimers();
  });

  afterAll(async function () {
    await database.drop();
  });

  describe('When several pods or restarts meet one day', function () {
    beforeEach(async function () {
      await database.addTicket({ key: 'GM-1', posted: UNTIL, merged: UNTIL - 5 });
    });

    it('should post once when two pods tick at the same moment', async function () {
      await Promise.all([tick(), tick()]);

      expect(slack.post).toHaveBeenCalledTimes(1);
      expect(await database.listDays()).toEqual([
        {
          day: TODAY,
          status: 'posted',
          covered_from: UNTIL - DAY,
          covered_until: UNTIL,
          claimed: NOW,
          reason: null,
          created: NOW,
          modified: NOW,
        },
      ]);
    });

    it('should post once more only for an overdue claim', async function () {
      const row: Omit<ReportedDay, 'status'> = {
        day: TODAY,
        covered_from: UNTIL - DAY,
        covered_until: UNTIL,
      };

      await database.addDay({ ...row, status: 'posting', claimed: NOW - 120_000 });
      await tick();

      expect(slack.post).not.toHaveBeenCalled();

      vi.setSystemTime(NOW + 1);
      await Promise.all([tick(), tick()]);
      await tick();

      expect(slack.post).toHaveBeenCalledTimes(1);
      expect(await statuses()).toEqual([{ day: TODAY, status: 'posted' }]);
    });

    it('should post once Slack is back, and drop the reason', async function () {
      slack.post.mockRejectedValueOnce(new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED'));

      await tick();

      expect(await database.listDays()).toMatchObject([
        { day: TODAY, status: 'retry', reason: 'connect ECONNREFUSED' },
      ]);

      await tick();
      await tick();

      expect(slack.post).toHaveBeenCalledTimes(2);
      expect(await database.listDays()).toMatchObject([
        { day: TODAY, status: 'posted', reason: null },
      ]);
    });
  });

  // NOTE: straight to the model: a tick stops before these guards unless two pods race
  describe('When a day has a row already', function () {
    it.each([
      { status: 'posting' as const, claimed: NOW - 120_000, isClaimed: false },
      { status: 'posting' as const, claimed: NOW - 120_001, isClaimed: true },
      { status: 'retry' as const, claimed: NOW, isClaimed: true },
      { status: 'posted' as const, claimed: 1, isClaimed: false },
      { status: 'empty' as const, claimed: null, isClaimed: false },
      { status: 'failed' as const, claimed: 1, isClaimed: false },
    ])(
      'should answer $isClaimed to a claim of one that is $status',
      async function ({ status, claimed, isClaimed }) {
        await database.addDay({ day: TODAY, status, claimed, covered_from: 1, covered_until: 2 });

        const [before]: DailyReportRow[] = await database.listDays();
        const changes: Partial<DailyReportRow> = {
          status: 'posting',
          covered_from: 3,
          covered_until: 4,
          claimed: NOW,
          modified: NOW,
        };

        const answer: boolean = await database.model().claim(TODAY, { from: 3, until: 4 }, NOW);

        expect(answer).toBe(isClaimed);
        expect(await database.listDays()).toEqual([{ ...before, ...(isClaimed && changes) }]);
      },
    );

    it('should not save it as empty', async function () {
      await database.addDay({
        day: TODAY,
        status: 'posting',
        claimed: 1,
        covered_from: 1,
        covered_until: 2,
      });

      const before: DailyReportRow[] = await database.listDays();

      await database.model().saveEmpty(TODAY, { from: 3, until: 4 }, NOW);

      expect(await database.listDays()).toEqual(before);
    });
  });

  describe('When it works out what a report covers', function () {
    it('should list a ticket at an edge in one report only, the first of 24 hours', async function () {
      await database.addTicket({ key: 'GM-1', posted: UNTIL - DAY, merged: 1 });
      await database.addTicket({ key: 'GM-3', posted: UNTIL, merged: UNTIL });
      await database.addTicket({ key: 'GM-2', posted: UNTIL - DAY + 1, merged: UNTIL - DAY });
      await database.addTicket({ key: 'GM-4', posted: UNTIL + 1, merged: UNTIL });
      await tick();

      vi.setSystemTime(NOW + DAY);
      await tick();

      expect(mergedKeys()).toEqual([['GM-2', 'GM-3'], ['GM-4']]);
    });

    it('should cover the empty and failed days since the last report', async function () {
      const day: Omit<ReportedDay, 'day' | 'status'> = {
        covered_from: UNTIL - 4 * DAY,
        covered_until: UNTIL - 3 * DAY,
      };

      await database.addDay({ ...day, day: '2026-12-27', status: 'posted' });
      await database.addDay({
        day: '2026-12-28',
        status: 'empty',
        covered_from: UNTIL - 3 * DAY,
        covered_until: UNTIL - 2 * DAY,
      });

      await database.addDay({
        day: '2026-12-29',
        status: 'failed',
        covered_from: UNTIL - 3 * DAY,
        covered_until: UNTIL - DAY,
      });

      await database.addTicket({ key: 'GM-1', posted: UNTIL - 3 * DAY, merged: 1 });
      await database.addTicket({ key: 'GM-2', posted: UNTIL - 3 * DAY + 1, merged: 1 });
      await tick();

      expect(mergedKeys()).toEqual([['GM-2']]);
    });

    it('should cover from the first day tried while none was posted', async function () {
      await database.addTicket({ key: 'GM-1', merged: UNTIL + 1 });
      await tick();
      await tick();

      vi.setSystemTime(NOW + 3 * DAY);
      await tick();

      expect(mergedKeys()).toEqual([['GM-1']]);
      expect(await database.listDays()).toMatchObject([
        { day: TODAY, status: 'empty', claimed: null },
        { day: '2027-01-02', status: 'posted', covered_from: UNTIL - DAY },
      ]);
    });

    it('should not list a done ticket again once it is edited', async function () {
      await database.addTicket({ key: 'GM-1', posted: UNTIL, merged: UNTIL });
      await tick();
      await database.editTicket('GM-1', NOW + DAY - 200_000);

      vi.setSystemTime(NOW + DAY);
      await tick();

      expect(mergedKeys()).toEqual([['GM-1']]);
      expect(await statuses()).toEqual([
        { day: TODAY, status: 'posted' },
        { day: '2026-12-31', status: 'empty' },
      ]);
    });
  });

  describe('When it reads the tickets', function () {
    async function addTickets(): Promise<void> {
      const merged: number = UNTIL - 1;

      await database.addTicket({ key: 'GM-1', merged });
      await database.addTicket({ key: 'GM-2', merged, status: 'cancelled' });
      await database.addTicket({ key: 'GM-3', merged, status: 'failed' });
      await database.addTicket({ key: 'GM-4', status: 'in_progress', station: 'build' });
      await database.addTicket({
        key: 'GM-5',
        status: 'waiting',
        station: 'build',
        gate: { kind: 'ui_check', created: NOW - 7_200_000 },
      });

      await database.addTicket({
        key: 'GM-6',
        status: 'waiting',
        station: 'plan',
        gate: { kind: 'plan_approval', created: NOW - 2 * DAY },
      });

      await database.addTicket({
        key: 'GM-7',
        status: 'failed',
        gate: { kind: 'plan_approval', created: NOW - DAY, status: 'approved' },
      });
    }

    it('should list done tickets as merged, and what is worked on and waits', async function () {
      await addTickets();
      await tick();

      expect(textsOf()).toEqual([
        [
          '*Forge: Wednesday, 30 December*',
          '*Merged (1)*',
          '• GM-1 Title of GM-1',
          '    [<https://github.com/Grey-Mother/GM-1/pull/1|gm-1#1>]',
          '*Agents are working on (1)*',
          '• GM-4 Title of GM-4: build',
          '*Waiting for a person (2)*',
          '• GM-6 Title of GM-6: plan approval, 2 days',
          '• GM-5 Title of GM-5: ui check, 2 hours',
        ].join('\n'),
      ]);
    });
  });
});
