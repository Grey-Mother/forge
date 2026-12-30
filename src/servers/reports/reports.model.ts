import {
  pullRequests,
  dailyReports,
  tickets,
  gates,
  runs,
} from '../../integrations/postgres/postgres.definitions';
import { DailyReportRow, PullRequestRow } from '../../integrations/postgres/postgres.types';
import { isNotNull, inArray, desc, max, sql, SQL } from 'drizzle-orm';
import { and, asc, lte, eq, gt, lt, or } from 'drizzle-orm';
import { Postgres } from '../../integrations/postgres';
import { Slack } from '../../helpers/constants';
import * as Types from './reports.types';

const ticketColumns = { id: tickets.id, key: tickets.key, title: tickets.title };

export class ReportsModel {
  constructor(private readonly db: Postgres) {}

  async find(day: string): Promise<DailyReportRow | undefined> {
    const [row]: DailyReportRow[] = await this.db
      .select()
      .from(dailyReports)
      .where(eq(dailyReports.day, day));

    return row;
  }

  // NOTE: where the next report starts: the end of the last one posted, else the start of the first day tried; undefined before any
  async findCoveredEnd(): Promise<number | undefined> {
    const [posted]: Pick<DailyReportRow, 'covered_until'>[] = await this.db
      .select({ covered_until: dailyReports.covered_until })
      .from(dailyReports)
      .where(eq(dailyReports.status, 'posted'))
      .orderBy(desc(dailyReports.day))
      .limit(1);

    if (posted) return posted.covered_until;

    const [oldest]: Pick<DailyReportRow, 'covered_from'>[] = await this.db
      .select({ covered_from: dailyReports.covered_from })
      .from(dailyReports)
      .orderBy(asc(dailyReports.day))
      .limit(1);

    return oldest?.covered_from;
  }

  // NOTE: false when another pod has the day; one statement, so only one pod ever gets true
  async claim(day: string, covered: Types.Covered, now: number): Promise<boolean> {
    const claim: Omit<DailyReportRow, 'day' | 'created'> = {
      ...toColumns(covered),
      status: 'posting',
      claimed: now,
      reason: null,
      modified: now,
    };

    const overdue: number = now - Slack.POST_OVERDUE_MS;
    const isFree: SQL | undefined = or(
      eq(dailyReports.status, 'retry'),
      and(eq(dailyReports.status, 'posting'), lt(dailyReports.claimed, overdue)),
    );

    const claimed: Pick<DailyReportRow, 'day'>[] = await this.db
      .insert(dailyReports)
      .values({ day, ...claim, created: now })
      .onConflictDoUpdate({ target: dailyReports.day, set: claim, setWhere: isFree })
      .returning({ day: dailyReports.day });

    const isClaimed: boolean = claimed.length > 0;

    return isClaimed;
  }

  // NOTE: changes nothing when the day has a row already, such as another pod's post
  async saveEmpty(day: string, covered: Types.Covered, now: number): Promise<void> {
    await this.db
      .insert(dailyReports)
      .values({ day, ...toColumns(covered), status: 'empty', created: now, modified: now })
      .onConflictDoNothing();
  }

  async save(day: string, { status, reason }: Types.ReportOutcome): Promise<void> {
    await this.db
      .update(dailyReports)
      .set({ status, reason: reason ?? null, modified: Date.now() })
      .where(eq(dailyReports.day, day));
  }

  // NOTE: the tickets that became done in that time, oldest first: when their post to Slack ended, else at their last merge
  async listMerged({ from, until }: Types.Covered): Promise<Types.MergedTicket[]> {
    const posts = this.db
      .select({ ticket_id: runs.ticket_id, last_post: max(runs.finished).as('last_post') })
      .from(runs)
      .where(eq(runs.station, 'deploy'))
      .groupBy(runs.ticket_id)
      .as('posts');

    const merges = this.db
      .select({
        ticket_id: pullRequests.ticket_id,
        last_merge: max(pullRequests.merged).as('last_merge'),
      })
      .from(pullRequests)
      .groupBy(pullRequests.ticket_id)
      .as('merges');

    const done: SQL<number> = sql<number>`coalesce(${posts.last_post}, ${merges.last_merge})`;
    const rows: Types.ReportTicket[] = await this.db
      .select(ticketColumns)
      .from(tickets)
      .leftJoin(posts, eq(posts.ticket_id, tickets.id))
      .leftJoin(merges, eq(merges.ticket_id, tickets.id))
      .where(and(eq(tickets.status, 'done'), gt(done, from), lte(done, until)))
      .orderBy(asc(done), asc(tickets.id));

    const merged: Types.MergedTicket[] = await this.withPulls(rows);

    return merged;
  }

  private async withPulls(rows: Types.ReportTicket[]): Promise<Types.MergedTicket[]> {
    const ids: string[] = rows.map(({ id }) => id);
    const pulls: (Types.ReportPull & Pick<PullRequestRow, 'ticket_id'>)[] = await this.db
      .select({
        ticket_id: pullRequests.ticket_id,
        repository: pullRequests.repository,
        number: pullRequests.number,
        url: pullRequests.url,
      })
      .from(pullRequests)
      .where(and(inArray(pullRequests.ticket_id, ids), isNotNull(pullRequests.merged)))
      .orderBy(asc(pullRequests.repository), asc(pullRequests.number));

    const merged: Types.MergedTicket[] = rows.map((row) => ({
      ...row,
      pull_requests: pulls
        .filter(({ ticket_id }) => ticket_id === row.id)
        .map(({ ticket_id: _ticketId, ...pull }) => pull),
    }));

    return merged;
  }

  async listWorking(): Promise<Types.WorkingTicket[]> {
    const working: Types.WorkingTicket[] = await this.db
      .select({ ...ticketColumns, station: tickets.station })
      .from(tickets)
      .where(eq(tickets.status, 'in_progress'))
      .orderBy(asc(tickets.created));

    return working;
  }

  // NOTE: the longest wait first
  async listWaiting(now: number): Promise<Types.WaitingTicket[]> {
    const rows = await this.db
      .select({ ...ticketColumns, kind: gates.kind, opened: gates.created })
      .from(gates)
      .innerJoin(tickets, eq(tickets.id, gates.ticket_id))
      .where(eq(gates.status, 'open'))
      .orderBy(asc(gates.created));

    const waiting: Types.WaitingTicket[] = rows.map(({ opened, ...ticket }) => ({
      ...ticket,
      waited: now - opened,
    }));

    return waiting;
  }
}

function toColumns({
  from,
  until,
}: Types.Covered): Pick<DailyReportRow, 'covered_from' | 'covered_until'> {
  const columns: Pick<DailyReportRow, 'covered_from' | 'covered_until'> = {
    covered_from: from,
    covered_until: until,
  };

  return columns;
}
