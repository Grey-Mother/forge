import { DailyReportRow } from '../../src/integrations/postgres/postgres.types';
import { ReportsService } from '../../src/servers/reports/reports.service';
import { GitHubRelease } from '../../src/integrations/github/github.types';
import { SlackClient } from '../../src/integrations/slack/slack.client';
import { ReportsModel } from '../../src/servers/reports/reports.model';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { SlackBlock } from '../../src/integrations/slack/slack.types';
import * as Types from '../../src/servers/reports/reports.types';
import { logger } from '../../src/helpers/logger';
import { Mock, Mocked, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { AxiosError } from 'axios';

const env: Record<string, unknown> = vi.hoisted(() => ({}));

// NOTE: the pauses between saves, which fake timers do not reach
vi.mock('timers/promises', () => ({ setTimeout: vi.fn() }));
vi.mock('../../src/helpers/env', () => ({ env }));
vi.mock('../../src/helpers/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe('ReportsService', function () {
  const MINUTE: number = 60_000;
  const DAY: number = 86_400_000;
  // NOTE: a Wednesday, 17:00 in Israel in winter
  const DUE: number = Date.parse('2026-12-30T15:00:00Z');

  const model: Mocked<Pick<ReportsModel, keyof ReportsModel>> = {
    find: vi.fn<ReportsModel['find']>(),
    findCoveredEnd: vi.fn<ReportsModel['findCoveredEnd']>(),
    claim: vi.fn<ReportsModel['claim']>(),
    saveEmpty: vi.fn<ReportsModel['saveEmpty']>(),
    save: vi.fn<ReportsModel['save']>(),
    listMerged: vi.fn<ReportsModel['listMerged']>(),
    listWorking: vi.fn<ReportsModel['listWorking']>(),
    listWaiting: vi.fn<ReportsModel['listWaiting']>(),
  };

  const client: Record<'listReleases' | 'getFile' | 'getPullRequest', Mock> = {
    listReleases: vi.fn(),
    getFile: vi.fn(),
    getPullRequest: vi.fn(),
  };

  const github: Record<'of', Mock> = { of: vi.fn() };
  const slack: Mocked<Pick<SlackClient, 'post'>> = { post: vi.fn<SlackClient['post']>() };

  let service: ReportsService;
  let ticket: Types.MergedTicket;

  function build(): ReportsService {
    const built: ReportsService = new ReportsService(
      model as unknown as ReportsModel,
      github as unknown as GitHubApps,
      slack as unknown as SlackClient,
    );

    return built;
  }

  // NOTE: starts the service so that its first tick falls on that moment
  async function tickAt(moment: string | number): Promise<void> {
    vi.setSystemTime(new Date(moment).getTime() - MINUTE);
    service.startSweep();

    await vi.advanceTimersByTimeAsync(MINUTE);
  }

  function row(status: Types.ReportStatus, claimed: number | null = null): DailyReportRow {
    const saved: DailyReportRow = {
      day: '2026-12-30',
      status,
      covered_from: 0,
      covered_until: 0,
      claimed,
      reason: null,
      created: 0,
      modified: 0,
    };

    return saved;
  }

  function release(tag: string, published: string, draft: boolean = false): GitHubRelease {
    const html_url: string = `https://github.com/Grey-Mother/grey-mother/releases/tag/${tag}`;

    const listed: GitHubRelease = {
      tag_name: tag,
      draft,
      published_at: draft ? null : published,
      html_url,
    };

    return listed;
  }

  function chart(versions: Record<string, string>): string {
    const dependencies: Types.ChartDependency[] = Object.entries(versions).map(
      ([name, version]) => ({ name, version }),
    );

    const text: string = JSON.stringify({ name: 'grey-mother', dependencies });

    return text;
  }

  function postedText(): string {
    const [, blocks = []]: [string, SlackBlock[]?] = slack.post.mock.calls[0];
    const text: string = blocks.map((block) => block.text.text).join('\n');

    return text;
  }

  function resetEnv(): void {
    Object.assign(env, {
      DAILY_REPORT_ENABLED: true,
      DAILY_REPORT_DAYS: ['sun', 'mon', 'tue', 'wed', 'thu'],
      DAILY_REPORT_TIME: '17:00',
      DAILY_REPORT_TIME_ZONE: 'Asia/Jerusalem',
      RUN_SWEEP_INTERVAL: MINUTE,
      PUBLIC_URL: '',
    });
  }

  function resetMocks(): void {
    vi.resetAllMocks();
    model.claim.mockResolvedValue(true);
    model.listMerged.mockResolvedValue([ticket]);
    model.listWorking.mockResolvedValue([]);
    model.listWaiting.mockResolvedValue([]);
    client.listReleases.mockResolvedValue([]);
    client.getPullRequest.mockResolvedValue({ body: null });
    github.of.mockReturnValue(client);
    slack.post.mockResolvedValue({ channel: 'deploys' });
  }

  beforeEach(function () {
    ticket = {
      id: randomUUID(),
      key: 'GM-1',
      title: 'Add a gate',
      pull_requests: [
        { repository: 'grey-mother/forge', number: 1, url: 'https://p.io/1' },
        { repository: 'grey-mother/forge-ui', number: 2, url: 'https://p.io/2' },
      ],
    };

    vi.useFakeTimers();
    resetEnv();
    resetMocks();

    service = build();
  });

  afterEach(async function () {
    await service.close();

    vi.useRealTimers();
  });

  describe('When it is off', function () {
    it('should start no timer while it is disabled', function () {
      env.DAILY_REPORT_ENABLED = false;

      service.startSweep();

      expect(vi.getTimerCount()).toBe(0);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('should start no timer without a channel, and say so', function () {
      service = new ReportsService(
        model as unknown as ReportsModel,
        github as unknown as GitHubApps,
      );

      service.startSweep();

      expect(vi.getTimerCount()).toBe(0);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        'DAILY_REPORT_ENABLED is true without SLACK_CHANNEL: no daily report is posted',
      );
    });
  });

  describe('When the clock is checked', function () {
    interface Clock {
      days: string[];
      time: string;
      zone: string;
    }

    const israel: Clock = {
      days: ['sun', 'mon', 'tue', 'wed', 'thu'],
      time: '17:00',
      zone: 'Asia/Jerusalem',
    };

    const newYork: Clock = { days: ['sun'], time: '02:30', zone: 'America/New_York' };

    it.each([
      { name: '16:59', at: '2026-12-30T14:59:00Z', day: undefined, ...israel },
      { name: '17:00 in winter', at: '2026-12-30T15:00:00Z', day: '2026-12-30', ...israel },
      { name: '16:59 in summer', at: '2026-07-01T13:59:00Z', day: undefined, ...israel },
      { name: '17:00 in summer', at: '2026-07-01T14:00:00Z', day: '2026-07-01', ...israel },
      { name: '23:59', at: '2026-12-30T21:59:00Z', day: '2026-12-30', ...israel },
      { name: 'midnight after it', at: '2026-12-30T22:00:00Z', day: undefined, ...israel },
      { name: 'Thursday', at: '2026-12-31T15:00:00Z', day: '2026-12-31', ...israel },
      { name: 'Friday', at: '2027-01-01T15:00:00Z', day: undefined, ...israel },
      { name: 'Saturday', at: '2027-01-02T15:00:00Z', day: undefined, ...israel },
      { name: 'Sunday', at: '2027-01-03T15:00:00Z', day: '2027-01-03', ...israel },
      // NOTE: on 14 March 2027 New York's clock goes from 01:59 to 03:00
      { name: 'before a skipped time', at: '2027-03-14T06:59:00Z', day: undefined, ...newYork },
      { name: 'after a skipped time', at: '2027-03-14T07:00:00Z', day: '2027-03-14', ...newYork },
    ])('should be due for $day at $name', async function ({ at, day, days, time, zone }) {
      env.DAILY_REPORT_DAYS = days;
      env.DAILY_REPORT_TIME = time;
      env.DAILY_REPORT_TIME_ZONE = zone;

      await tickAt(at);

      expect(model.find.mock.calls).toEqual(day ? [[day]] : []);
      expect(slack.post).toHaveBeenCalledTimes(day ? 1 : 0);
    });
  });

  describe('When the day has a row already', function () {
    it.each([
      { name: 'posted', status: 'posted' as const, claimed: null, posts: 0 },
      { name: 'empty', status: 'empty' as const, claimed: null, posts: 0 },
      { name: 'failed', status: 'failed' as const, claimed: null, posts: 0 },
      { name: 'posting now', status: 'posting' as const, claimed: DUE - 120_000, posts: 0 },
      { name: 'posting, overdue', status: 'posting' as const, claimed: DUE - 120_001, posts: 1 },
      { name: 'retry', status: 'retry' as const, claimed: DUE, posts: 1 },
    ])('should post $posts times for $name', async function ({ status, claimed, posts }) {
      model.find.mockResolvedValue(row(status, claimed));

      await tickAt(DUE);

      expect(slack.post).toHaveBeenCalledTimes(posts);
      expect(model.claim).toHaveBeenCalledTimes(posts);
    });

    it('should not post when another pod claims the day first', async function () {
      model.claim.mockResolvedValue(false);

      await tickAt(DUE);

      expect(slack.post).not.toHaveBeenCalled();
      expect(model.save).not.toHaveBeenCalled();
    });
  });

  describe('When it works out the time it covers', function () {
    const until: number = DUE - 2 * MINUTE;

    it.each([
      { name: '24 hours for the first', end: undefined, from: until - DAY },
      { name: 'everything since the last', end: DUE - 3 * DAY, from: DUE - 3 * DAY },
    ])('should cover $name', async function ({ end, from }) {
      model.findCoveredEnd.mockResolvedValue(end);

      await tickAt(DUE);

      expect(model.listMerged).toHaveBeenCalledExactlyOnceWith({ from, until });
      expect(model.claim).toHaveBeenCalledExactlyOnceWith('2026-12-30', { from, until }, DUE);
    });
  });

  describe('When Slack answers', function () {
    const down: AxiosError = new AxiosError('connect ECONNREFUSED', 'ECONNREFUSED');
    const timeout: AxiosError = new AxiosError('timeout of 10000ms exceeded', 'ECONNABORTED');

    it('should save the day as posted', async function () {
      await tickAt(DUE);

      expect(slack.post).toHaveBeenCalledExactlyOnceWith(
        'Forge: Wednesday, 30 December',
        expect.any(Array),
      );

      expect(model.save).toHaveBeenCalledExactlyOnceWith('2026-12-30', { status: 'posted' });
    });

    it('should save retry while Slack is down, and post once it is back', async function () {
      slack.post.mockRejectedValueOnce(down);
      model.save.mockImplementation(async (_day, { status }) => {
        model.find.mockResolvedValue(row(status, Date.now()));
      });

      await tickAt(DUE);

      expect(model.save).toHaveBeenLastCalledWith('2026-12-30', {
        status: 'retry',
        reason: 'connect ECONNREFUSED',
      });

      await vi.advanceTimersByTimeAsync(3 * MINUTE);

      expect(slack.post).toHaveBeenCalledTimes(2);
      expect(model.save).toHaveBeenLastCalledWith('2026-12-30', { status: 'posted' });
    });

    it.each([
      {
        name: 'a timeout',
        err: timeout,
        reason: 'Slack did not answer in time, so the message may be posted',
      },
      {
        name: 'a refusal',
        err: new Error('Slack refused it: not_in_channel'),
        reason: 'Slack refused it: not_in_channel',
      },
    ])('should save failed after $name, with no second post', async function ({ err, reason }) {
      slack.post.mockRejectedValue(err);
      model.save.mockImplementation(async (_day, { status }) => {
        model.find.mockResolvedValue(row(status, Date.now()));
      });

      await tickAt(DUE);
      await vi.advanceTimersByTimeAsync(10 * MINUTE);

      expect(slack.post).toHaveBeenCalledTimes(1);
      expect(model.save).toHaveBeenCalledExactlyOnceWith('2026-12-30', {
        status: 'failed',
        reason,
      });

      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { day: '2026-12-30', reason },
        'Failed to post the daily report; the next one covers its time',
      );
    });
  });

  describe('When the report cannot be written', function () {
    it('should claim no day and log the whole error', async function () {
      model.listWaiting.mockResolvedValue([{} as Types.WaitingTicket]);

      await tickAt(DUE);

      expect(model.claim).not.toHaveBeenCalled();
      expect(slack.post).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        {
          day: '2026-12-30',
          err: new TypeError("Cannot read properties of undefined (reading 'replaceAll')"),
        },
        'Failed to make the daily report or save how it went',
      );
    });
  });

  describe('When the database fails', function () {
    const err: Error = new Error('connection terminated');

    it('should save again without posting again', async function () {
      model.save.mockRejectedValueOnce(err).mockRejectedValueOnce(err);

      await tickAt(DUE);

      expect(model.save).toHaveBeenCalledTimes(3);
      expect(slack.post).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should log a day it cannot save after 5 tries', async function () {
      model.save.mockRejectedValue(err);

      await tickAt(DUE);

      expect(model.save).toHaveBeenCalledTimes(5);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { day: '2026-12-30', err },
        'Failed to make the daily report or save how it went',
      );
    });

    it('should log a failed read and post at the next tick', async function () {
      model.find.mockRejectedValueOnce(err);

      await tickAt(DUE);

      expect(slack.post).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { day: '2026-12-30', err },
        'Failed to make the daily report or save how it went',
      );

      await vi.advanceTimersByTimeAsync(MINUTE);

      expect(slack.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('When nothing was released or merged', function () {
    beforeEach(function () {
      model.listMerged.mockResolvedValue([]);
      model.listWorking.mockResolvedValue([
        { id: randomUUID(), key: 'GM-2', title: 'Work', station: 'build' },
      ]);
    });

    it('should save the day as empty, and post nothing later that day', async function () {
      model.saveEmpty.mockImplementation(async () => {
        model.find.mockResolvedValue(row('empty'));
        model.listMerged.mockResolvedValue([ticket]);
      });

      await tickAt(DUE);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);

      const until: number = DUE - 2 * MINUTE;

      expect(model.saveEmpty).toHaveBeenCalledExactlyOnceWith(
        '2026-12-30',
        { from: until - DAY, until },
        DUE,
      );

      expect(model.claim).not.toHaveBeenCalled();
      expect(slack.post).not.toHaveBeenCalled();
    });
  });

  describe('When there are releases', function () {
    function isLatest(ref: string): boolean {
      const latest: boolean = ref === 'v0.13.0';

      return latest;
    }

    // NOTE: how zod refuses a chart whose dependencies are no list
    function noArray(received: string): string {
      const message: string = `Invalid input: expected array, received ${received}`;
      const issue: object = {
        expected: 'array',
        code: 'invalid_type',
        path: ['dependencies'],
        message,
      };

      const text: string = JSON.stringify([issue], null, 2);

      return text;
    }

    beforeEach(function () {
      model.listMerged.mockResolvedValue([]);
      client.listReleases.mockResolvedValue([
        release('v0.14.0', '', true),
        release('v0.13.0', '2026-12-30T10:00:00Z'),
        release('v0.12.0', '2026-12-29T10:00:00Z'),
      ]);

      client.getFile.mockImplementation(async (_repo: string, _path: string, ref: string) =>
        isLatest(ref)
          ? chart({ forge: '1.13.0', 'forge-ui': '1.10.0', runner: '1.0.0' })
          : chart({ forge: '1.12.0', 'forge-ui': '1.9.0', runner: '1.0.0' }),
      );
    });

    it('should name only the components that changed, and no draft', async function () {
      await tickAt(DUE);

      expect(postedText()).toBe(
        [
          '*Forge: Wednesday, 30 December*',
          '*Released (1)*',
          '• Forge 0.13.0: <https://github.com/Grey-Mother/forge/releases/tag/v1.13.0|forge 1.13.0>, <https://github.com/Grey-Mother/forge-ui/releases/tag/v1.10.0|forge-ui 1.10.0>  [<https://github.com/Grey-Mother/grey-mother/releases/tag/v0.13.0|notes>]',
        ].join('\n'),
      );

      expect(client.getFile.mock.calls).toEqual([
        ['Grey-Mother/grey-mother', 'chart/grey-mother/Chart.yaml', 'v0.13.0'],
        ['Grey-Mother/grey-mother', 'chart/grey-mother/Chart.yaml', 'v0.12.0'],
      ]);
    });

    it('should list two releases oldest first, all components for one with none before', async function () {
      model.findCoveredEnd.mockResolvedValue(DUE - 3 * DAY);

      await tickAt(DUE);

      const text: string = postedText();

      expect(text).toContain('*Released (2)*');
      expect(text).toMatch(/Forge 0\.12\.0: .*forge 1\.12\.0.*forge-ui 1\.9\.0.*runner 1\.0\.0/);
      expect(text.indexOf('Forge 0.12.0')).toBeLessThan(text.indexOf('Forge 0.13.0'));
    });

    it('should drop a component whose name or version is not one', async function () {
      client.getFile.mockImplementation(async (_repo: string, _path: string, ref: string) =>
        isLatest(ref) ? chart({ '<!here>': '1.0.0', forge: '~1.13', ui: '1.10.0' }) : chart({}),
      );

      await tickAt(DUE);

      expect(postedText()).toMatch(/Forge 0\.13\.0: <[^>]*\|ui 1\.10\.0> {2}\[/);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
        { tag: 'v0.13.0', dropped: 2 },
        'The daily report leaves out unusual components',
      );
    });

    it.each([
      { name: 'at the start', at: -DAY, releases: 0 },
      { name: 'just after the start', at: 1 - DAY, releases: 1 },
      { name: 'at the end', at: 0, releases: 1 },
      { name: 'just after the end', at: 1, releases: 0 },
    ])('should list $releases releases for one $name', async function ({ at, releases }) {
      const published: string = new Date(DUE - 2 * MINUTE + at).toISOString();

      client.listReleases.mockResolvedValue([release('v0.13.0', published)]);

      await tickAt(DUE);

      expect(slack.post).toHaveBeenCalledTimes(releases);
    });

    it('should read the charts of only the 20 releases it shows', async function () {
      client.listReleases.mockResolvedValue(
        Array.from({ length: 21 }, () => release('v0.13.0', '2026-12-30T10:00:00Z')),
      );

      await tickAt(DUE);

      // NOTE: its own and the one before, which the oldest release has not
      expect(client.getFile).toHaveBeenCalledTimes(39);
      expect(postedText()).toContain('*Released (21)*');
    });

    it.each([
      {
        name: 'cannot be read',
        answer: () => Promise.reject(new Error('Not Found')),
        error: 'Not Found',
      },
      {
        name: 'is no chart',
        answer: () => Promise.resolve('dependencies: 5'),
        error: noArray('number'),
      },
      {
        name: 'has no dependencies',
        answer: () => Promise.resolve('a: 1'),
        error: noArray('undefined'),
      },
      {
        name: 'is no YAML',
        answer: () => Promise.resolve('a: ['),
        error:
          'unexpected end of the stream within a flow collection (2:1)\n\n 1 | a: [\n 2 | \n-----^',
      },
    ])('should name the release alone when a chart $name', async function ({ answer, error }) {
      client.getFile.mockImplementation(answer);

      await tickAt(DUE);

      expect(postedText()).toContain('• Forge 0.13.0  [<');
      expect(logger.warn).toHaveBeenCalledWith(
        { what: 'the chart of v0.13.0', error },
        'Failed to read GitHub, so the daily report leaves this out',
      );
    });
  });

  describe('When there are merged tickets', function () {
    it('should take the summary of the first pull request that has one', async function () {
      const bodies: Record<number, string> = { 1: 'Nothing.', 2: '## Summary\nAdds a gate.' };

      client.getPullRequest.mockImplementation(async (_repo: string, number: number) => ({
        body: bodies[number],
      }));

      await tickAt(DUE);

      expect(postedText()).toContain(
        '• GM-1 Add a gate\n    Adds a gate.\n    [<https://p.io/1|forge#1>] [<https://p.io/2|forge-ui#2>]',
      );
    });

    it('should ask 10 pull requests of a ticket for a summary at most', async function () {
      const [pull]: Types.ReportPull[] = ticket.pull_requests;

      ticket.pull_requests = Array.from({ length: 11 }, () => pull);

      await tickAt(DUE);

      expect(client.getPullRequest).toHaveBeenCalledTimes(10);
    });

    it('should read summaries of only the 20 tickets it shows', async function () {
      const pull_requests: Types.ReportPull[] = ticket.pull_requests.slice(0, 1);

      model.listMerged.mockResolvedValue(
        Array.from({ length: 25 }, () => ({ ...ticket, pull_requests })),
      );

      await tickAt(DUE);

      expect(client.getPullRequest).toHaveBeenCalledTimes(20);
      expect(postedText()).toContain('*Merged (25)*');
    });
  });

  describe('When GitHub cannot be read', function () {
    it.each([
      {
        name: 'is down',
        arrange: () => {
          client.listReleases.mockRejectedValue(new Error('Server Error'));
          client.getPullRequest.mockRejectedValue(new Error('Server Error'));
        },
      },
      {
        name: 'has no App for the organization',
        arrange: () => {
          github.of.mockImplementation(() => {
            throw new Error('Server Error');
          });
        },
      },
    ])('should post the rest when it $name', async function ({ arrange }) {
      arrange();

      await tickAt(DUE);

      expect(postedText()).toContain('*Merged (1)*\n• GM-1 Add a gate\n    [<');
      expect(postedText()).not.toContain('Released');
      expect(logger.warn).toHaveBeenCalledWith(
        { what: 'releases', error: 'Server Error' },
        'Failed to read GitHub, so the daily report leaves this out',
      );

      expect(logger.warn).toHaveBeenCalledTimes(3);
    });

    it('should start no read after 60 seconds, and post the rest', async function () {
      client.listReleases.mockImplementation(async () => {
        vi.setSystemTime(Date.now() + MINUTE);

        return [];
      });

      await tickAt(DUE);

      expect(client.getPullRequest).not.toHaveBeenCalled();
      expect(postedText()).toContain('*Merged (1)*\n• GM-1 Add a gate\n    [<');
      expect(logger.warn).toHaveBeenCalledWith(
        { what: 'the summary of GM-1 in grey-mother/forge#1' },
        'GitHub is slow, so the daily report leaves this out',
      );
    });
  });

  describe('When a tick takes long', function () {
    it('should skip the ticks until it is done, and post once', async function () {
      const reading: PromiseWithResolvers<GitHubRelease[]> = Promise.withResolvers();

      client.listReleases.mockReturnValue(reading.promise);

      await tickAt(DUE);
      await vi.advanceTimersByTimeAsync(5 * MINUTE);

      expect(model.find).toHaveBeenCalledTimes(1);

      reading.resolve([]);

      await vi.advanceTimersByTimeAsync(0);

      expect(slack.post).toHaveBeenCalledTimes(1);
    });
  });

  describe('When forge closes', function () {
    it('should not wait for GitHub, and post nothing', async function () {
      const reading: PromiseWithResolvers<GitHubRelease[]> = Promise.withResolvers();

      client.listReleases.mockReturnValue(reading.promise);

      await tickAt(DUE);
      await service.close();

      reading.resolve([]);

      await vi.advanceTimersByTimeAsync(5 * MINUTE);

      expect(client.getPullRequest).not.toHaveBeenCalled();
      expect(model.claim).not.toHaveBeenCalled();
      expect(model.saveEmpty).not.toHaveBeenCalled();
      expect(slack.post).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('should wait for an open post and its save', async function () {
      const posting: PromiseWithResolvers<{ channel: string }> = Promise.withResolvers();
      const closed: Mock = vi.fn();

      async function close(): Promise<void> {
        await service.close();

        closed();
      }

      slack.post.mockReturnValue(posting.promise);

      await tickAt(DUE);

      const closing: Promise<void> = close();

      await vi.advanceTimersByTimeAsync(1_000);

      expect(closed).not.toHaveBeenCalled();

      posting.resolve({ channel: 'deploys' });

      await closing;

      expect(model.save).toHaveBeenCalledExactlyOnceWith('2026-12-30', { status: 'posted' });
    });
  });
});
