import { PullRequestRow, TicketRow } from '../../integrations/postgres/postgres.types';
import { Weekdays } from '../../helpers/constants';
import { z } from 'zod';

export type Weekday = (typeof Weekdays)[number];

export const REPORT_STATUSES = ['retry', 'posting', 'posted', 'empty', 'failed'] as const;

export type ReportStatus = (typeof REPORT_STATUSES)[number];

// NOTE: the time a report covers: after `from`, up to and with `until`, in epoch ms
export interface Covered {
  from: number;
  until: number;
}

// NOTE: how a post to Slack went, as its day is saved
export interface ReportOutcome {
  status: Exclude<ReportStatus, 'posting' | 'empty'>;
  reason?: string;
}

// NOTE: a moment as the clock of DAILY_REPORT_TIME_ZONE shows it: day is YYYY-MM-DD, time is HH:MM
export interface LocalTime {
  day: string;
  weekday: string;
  time: string;
}

export interface ReportComponent {
  name: string;
  version: string;
  url: string;
}

// NOTE: components are the ones whose version changed; none when their versions could not be read
export interface ReportRelease {
  version: string;
  url: string;
  components: ReportComponent[];
}

export type ReportPull = Pick<PullRequestRow, 'repository' | 'number' | 'url'>;
export type ReportTicket = Pick<TicketRow, 'id' | 'key' | 'title'>;

export interface MergedTicket extends ReportTicket {
  pull_requests: ReportPull[];
  summary?: string;
}

export interface WorkingTicket extends ReportTicket {
  station: string;
}

// NOTE: waited is how long its gate has been open, in ms
export interface WaitingTicket extends ReportTicket {
  kind: string;
  waited: number;
}

export interface DailyReport {
  day: string;
  releases: ReportRelease[];
  merged: MergedTicket[];
  working: WorkingTicket[];
  waiting: WaitingTicket[];
}

// NOTE: a release that is no draft, by when it was published, in epoch ms
export interface PublishedRelease {
  tag: string;
  url: string;
  published: number;
  // NOTE: the tag of the release before it; none for the oldest one read
  before?: string;
}

// NOTE: the part of a Chart.yaml the report reads
export const chartSchema = z.object({
  dependencies: z.array(z.object({ name: z.string(), version: z.string() })).default([]),
});

export type Chart = z.infer<typeof chartSchema>;
export type ChartDependency = Chart['dependencies'][number];
