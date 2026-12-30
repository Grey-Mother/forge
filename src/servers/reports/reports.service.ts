import { toSlackError, isSlackDown, SlackClient } from '../../integrations/slack/slack.client';
import { GitHubPullRequest, GitHubRelease } from '../../integrations/github/github.types';
import { toReportHeading, toReportBlocks } from '../../integrations/slack/slack.report';
import { ShutdownPriorities, Reports, Slack, Time } from '../../helpers/constants';
import { DailyReportRow } from '../../integrations/postgres/postgres.types';
import { toGitHubError } from '../../integrations/github/github.client';
import { toSummary } from '../../integrations/github/github.summary';
import { GitHubApps } from '../../integrations/github/github.apps';
import { SlackBlock } from '../../integrations/slack/slack.types';
import { setTimeout as sleep } from 'timers/promises';
import { toLoggable } from '../../helpers/errors';
import { ReportsModel } from './reports.model';
import { isEmpty } from '../../helpers/utils';
import { logger } from '../../helpers/logger';
import * as Types from './reports.types';
import { env } from '../../helpers/env';
import { load } from 'js-yaml';

// NOTE: posts one report a day to Slack; daily_reports keeps it to one across restarts and pods
export class ReportsService {
  readonly shutdownPriority: number = ShutdownPriorities.REPORTS;
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;
  private posting?: Promise<void>;
  private closing: boolean = false;

  constructor(
    private readonly reportsModel: ReportsModel,
    private readonly github: GitHubApps,
    private readonly slack?: SlackClient,
  ) {}

  // NOTE: skips a tick while its last one still runs
  startSweep(): void {
    if (!env.DAILY_REPORT_ENABLED) return;

    const slack: SlackClient | undefined = this.slack;

    if (!slack) {
      logger.warn('DAILY_REPORT_ENABLED is true without SLACK_CHANNEL: no daily report is posted');

      return;
    }

    this.timer = setInterval((): void => {
      this.ticking ??= this.runTick(slack);
    }, env.RUN_SWEEP_INTERVAL);
  }

  // NOTE: waits for an open post and its save, never for the reads before them; tick logs how they went
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.timer);

    await Promise.allSettled([this.posting]);

    logger.info('Stopped the daily report');
  }

  private async runTick(slack: SlackClient): Promise<void> {
    try {
      await this.tick(slack);
    } finally {
      this.ticking = undefined;
    }
  }

  private async tick(slack: SlackClient): Promise<void> {
    const now: number = Date.now();
    const local: Types.LocalTime = this.toLocalTime(now);

    if (!this.isDue(local)) return;

    try {
      await this.report(slack, local.day, now);
    } catch (err) {
      const log: object = { day: local.day, err: toLoggable(err) };

      logger.error(log, 'Failed to make the daily report or save how it went');
    }
  }

  // NOTE: by the local clock, so daylight saving needs no arithmetic; over at midnight, as the day is then another
  private isDue({ weekday, time }: Types.LocalTime): boolean {
    const isDay: boolean = env.DAILY_REPORT_DAYS.some((day) => day === weekday);
    const isDue: boolean = isDay && time >= env.DAILY_REPORT_TIME;

    return isDue;
  }

  private toLocalTime(now: number): Types.LocalTime {
    const format: Intl.DateTimeFormat = new Intl.DateTimeFormat(Reports.CLOCK_LANGUAGE, {
      timeZone: env.DAILY_REPORT_TIME_ZONE,
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });

    const entries: [string, string][] = format
      .formatToParts(now)
      .map(({ type, value }) => [type, value]);

    const parts: Record<string, string> = Object.fromEntries(entries);
    const local: Types.LocalTime = {
      day: `${parts.year}-${parts.month}-${parts.day}`,
      weekday: parts.weekday.toLowerCase(),
      time: `${parts.hour}:${parts.minute}`,
    };

    return local;
  }

  private async report(slack: SlackClient, day: string, now: number): Promise<void> {
    const row: DailyReportRow | undefined = await this.reportsModel.find(day);

    if (row && !this.isOpen(row, now)) return;

    const covered: Types.Covered = await this.getCovered(now);
    const report: Types.DailyReport = await this.collect(day, covered, now);

    if (this.closing) return;

    if (this.isQuiet(report)) {
      await this.reportsModel.saveEmpty(day, covered, now);

      logger.info(
        { day },
        'No merged ticket and no release that could be read, so no daily report',
      );

      return;
    }

    this.posting = this.publish(slack, report, covered);

    await this.posting;
  }

  // NOTE: whether the day may still be posted; its claim checks this again
  private isOpen({ status, claimed }: DailyReportRow, now: number): boolean {
    switch (status) {
      case 'retry':
        return true;

      case 'posting': {
        const overdue: boolean = (claimed ?? 0) < now - Slack.POST_OVERDUE_MS;

        return overdue;
      }

      case 'posted':
      case 'empty':
      case 'failed':
        return false;

      default: {
        const unknown: never = status;

        return unknown;
      }
    }
  }

  private async getCovered(now: number): Promise<Types.Covered> {
    const until: number = now - Reports.SETTLE_MS;
    const last: number | undefined = await this.reportsModel.findCoveredEnd();
    // NOTE: the first report covers one day
    const covered: Types.Covered = { from: last ?? until - Time.DAY_MS, until };

    return covered;
  }

  private isQuiet({ releases, merged }: Types.DailyReport): boolean {
    const quiet: boolean = isEmpty(releases) && isEmpty(merged);

    return quiet;
  }

  // NOTE: GitHub last, as only its reads may be left out
  private async collect(
    day: string,
    covered: Types.Covered,
    now: number,
  ): Promise<Types.DailyReport> {
    const listed: Types.MergedTicket[] = await this.reportsModel.listMerged(covered);
    const working: Types.WorkingTicket[] = await this.reportsModel.listWorking();
    const waiting: Types.WaitingTicket[] = await this.reportsModel.listWaiting(now);
    const deadline: number = Date.now() + Reports.READ_BUDGET_MS;
    const releases: Types.ReportRelease[] = await this.getReleases(covered, deadline);
    const merged: Types.MergedTicket[] = await this.withSummaries(listed, deadline);
    const report: Types.DailyReport = { day, releases, merged, working, waiting };

    return report;
  }

  private async publish(
    slack: SlackClient,
    report: Types.DailyReport,
    covered: Types.Covered,
  ): Promise<void> {
    const { day }: Types.DailyReport = report;
    // NOTE: written before the claim, so a report that cannot be written claims no day
    const text: string = toReportHeading(report);
    const blocks: SlackBlock[] = toReportBlocks(report, env.PUBLIC_URL);
    const now: number = Date.now();
    const isClaimed: boolean = await this.reportsModel.claim(day, covered, now);

    if (!isClaimed) return;

    const outcome: Types.ReportOutcome = await this.post(slack, day, text, blocks);

    await this.save(day, outcome);
  }

  // NOTE: only a Slack that surely posted nothing is tried again; after a timeout it may have the report
  private async post(
    slack: SlackClient,
    day: string,
    text: string,
    blocks: SlackBlock[],
  ): Promise<Types.ReportOutcome> {
    try {
      await slack.post(text, blocks);

      logger.info({ day }, 'Posted the daily report');

      return { status: 'posted' };
    } catch (err) {
      const reason: string = toSlackError(err);

      if (isSlackDown(err)) {
        logger.warn({ day, reason }, 'Slack is down; the next sweep posts the daily report again');

        return { status: 'retry', reason };
      }

      logger.error(
        { day, reason },
        'Failed to post the daily report; the next one covers its time',
      );

      return { status: 'failed', reason };
    }
  }

  // NOTE: tried again, as a report whose post is not saved is posted twice
  private async save(
    day: string,
    outcome: Types.ReportOutcome,
    tries: number = Slack.SAVE_TRIES,
  ): Promise<void> {
    try {
      await this.reportsModel.save(day, outcome);
    } catch (err) {
      if (this.isLastTry(tries)) throw err;

      const left: number = tries - 1;

      await sleep(Slack.SAVE_DELAY_MS);
      await this.save(day, outcome, left);
    }
  }

  private isLastTry(tries: number): boolean {
    const last: boolean = tries <= 1;

    return last;
  }

  // NOTE: whether the message has room for the item, so nothing is read for one it leaves out
  private isShown(index: number): boolean {
    const shown: boolean = index < Reports.MAX_ITEMS;

    return shown;
  }

  // NOTE: oldest first; the components of only those the message has room for
  private async getReleases(
    { from, until }: Types.Covered,
    deadline: number,
  ): Promise<Types.ReportRelease[]> {
    const answer: GitHubRelease[] | undefined = await this.read('releases', deadline, () =>
      this.github.of(Reports.REPOSITORY).listReleases(Reports.REPOSITORY),
    );

    const listed: GitHubRelease[] = answer ?? [];
    const covered: Types.PublishedRelease[] = this.toPublished(listed).filter(
      ({ published }) => published > from && published <= until,
    );

    const releases: Types.ReportRelease[] = [];

    for (const [index, release] of covered.entries()) {
      const components: Types.ReportComponent[] = this.isShown(index)
        ? await this.getComponents(release, deadline)
        : [];

      const version: string = release.tag.replace(Reports.TAG_PREFIX, '');

      releases.push({ version, url: release.url, components });
    }

    return releases;
  }

  private toPublished(releases: GitHubRelease[]): Types.PublishedRelease[] {
    const published: Types.PublishedRelease[] = releases
      .flatMap(({ tag_name: tag, html_url: url, draft, published_at }) =>
        draft || !published_at ? [] : [{ tag, url, published: Date.parse(published_at) }],
      )
      .sort((first, second) => first.published - second.published)
      .map((release, index, sorted) => ({ ...release, before: sorted[index - 1]?.tag }));

    return published;
  }

  // NOTE: the components whose version differs from the release before, or all without one; none when a chart cannot be read
  private async getComponents(
    { tag, before }: Types.PublishedRelease,
    deadline: number,
  ): Promise<Types.ReportComponent[]> {
    const current: Types.ChartDependency[] | undefined = await this.readChart(tag, deadline);
    const previous: Types.ChartDependency[] | undefined = before
      ? await this.readChart(before, deadline)
      : [];

    if (!current || !previous) return [];

    const entries: [string, string][] = previous.map(({ name, version }) => [name, version]);
    const versions: Map<string, string> = new Map(entries);

    const components: Types.ReportComponent[] = current
      .filter(({ name, version }) => versions.get(name) !== version)
      .map(({ name, version }) => ({
        name,
        version,
        url: `${Reports.COMPONENTS_URL}${name}${Reports.RELEASE_PATH}${version}`,
      }));

    return components;
  }

  // NOTE: only the names and versions that look like one, as they become links
  private async readChart(
    tag: string,
    deadline: number,
  ): Promise<Types.ChartDependency[] | undefined> {
    const dependencies: Types.ChartDependency[] | undefined = await this.read(
      `the chart of ${tag}`,
      deadline,
      async () => {
        const text: string = await this.github
          .of(Reports.REPOSITORY)
          .getFile(Reports.REPOSITORY, Reports.CHART_PATH, tag);

        const loaded: unknown = load(text);
        const chart: Types.Chart = Types.chartSchema.parse(loaded);

        return chart.dependencies;
      },
    );

    if (!dependencies) return undefined;

    const known: Types.ChartDependency[] = dependencies.filter(
      ({ name, version }) => Reports.COMPONENT_NAME.test(name) && Reports.VERSION.test(version),
    );

    const dropped: number = dependencies.length - known.length;

    if (dropped) logger.warn({ tag, dropped }, 'The daily report leaves out unusual components');

    return known;
  }

  // NOTE: of only the tickets and pull requests the message has room for
  private async withSummaries(
    tickets: Types.MergedTicket[],
    deadline: number,
  ): Promise<Types.MergedTicket[]> {
    const merged: Types.MergedTicket[] = [];

    for (const [index, ticket] of tickets.entries()) {
      const summary: string | undefined = this.isShown(index)
        ? await this.getSummary(ticket, deadline)
        : undefined;

      merged.push({ ...ticket, ...(summary && { summary }) });
    }

    return merged;
  }

  private async getSummary(
    { key, pull_requests }: Types.MergedTicket,
    deadline: number,
  ): Promise<string | undefined> {
    for (const { repository, number } of pull_requests.slice(0, Reports.MAX_PULLS)) {
      const pull: GitHubPullRequest | undefined = await this.read(
        `the summary of ${key} in ${repository}#${number}`,
        deadline,
        () => this.github.of(repository).getPullRequest(repository, number),
      );

      const summary: string | undefined = pull && toSummary(pull.body);

      if (summary) return summary;
    }

    return undefined;
  }

  // NOTE: undefined for what GitHub did not answer: the report goes out without that part
  private async read<T>(
    what: string,
    deadline: number,
    ask: () => Promise<T>,
  ): Promise<T | undefined> {
    if (this.closing) return undefined;

    if (Date.now() >= deadline) {
      logger.warn({ what }, 'GitHub is slow, so the daily report leaves this out');

      return undefined;
    }

    try {
      const answer: T = await ask();

      return answer;
    } catch (err) {
      const error: string = toGitHubError(err);

      logger.warn({ what, error }, 'Failed to read GitHub, so the daily report leaves this out');

      return undefined;
    }
  }
}
