import {
  dailyReports,
  gates,
  pullRequests,
  runs,
  tickets,
} from '../../src/integrations/postgres/postgres.definitions';
import { DailyReportRow, Postgres } from '../../src/integrations/postgres/postgres.types';
import { ReportsService } from '../../src/servers/reports/reports.service';
import { ReportsModel } from '../../src/servers/reports/reports.model';
import { SlackClient } from '../../src/integrations/slack/slack.client';
import { GitHubApps } from '../../src/integrations/github/github.apps';
import { drizzle } from 'drizzle-orm/node-postgres';
import { ScratchDatabase } from './migrations';
import { buildPipeline } from './builders';
import { asc, eq } from 'drizzle-orm';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';

export interface ReportedTicket {
  key: string;
  status?: string;
  station?: string;
  // NOTE: when its deploy run finished; without one it has no deploy run
  posted?: number;
  // NOTE: when its pull request merged; without one that is still open
  merged?: number;
  // NOTE: the kind of its open gate, and since when
  gate?: { kind: string; created: number };
}

// NOTE: tickets at exact times in a database of their own, which no API can make: other suites' tickets would be in a report too
export class ReportsDatabase {
  private readonly scratch: ScratchDatabase = new ScratchDatabase();
  private pool?: Pool;

  async create(): Promise<void> {
    await this.scratch.create();
    await this.scratch.migrateThrough('0012_daily_reports');

    this.pool = new Pool({ connectionString: this.scratch.url() });
  }

  async drop(): Promise<void> {
    await this.pool?.end();
    await this.scratch.drop();
  }

  async clear(): Promise<void> {
    await this.db().delete(dailyReports);
    await this.db().delete(tickets);
    await this.db().delete(runs);
  }

  // NOTE: a pod of forge, with a GitHub that has no releases and no summaries
  buildService(slack: Pick<SlackClient, 'post'>): ReportsService {
    const client = {
      listReleases: async (): Promise<never[]> => [],
      getPullRequest: async (): Promise<{ body: null }> => ({ body: null }),
    };

    const github = { of: () => client } as unknown as GitHubApps;
    const model: ReportsModel = new ReportsModel(this.db());
    const service: ReportsService = new ReportsService(model, github, slack as SlackClient);

    return service;
  }

  async addTicket({
    key,
    status = 'done',
    station = 'deploy',
    posted,
    merged,
    gate,
  }: ReportedTicket): Promise<void> {
    const id: string = randomUUID();
    const buildId: string = randomUUID();
    const times = { created: 0, modified: 0 };
    const run = { ticket_id: id, ticket_key: key, attempt: 1, status: 'succeeded', ...times };

    await this.db()
      .insert(tickets)
      .values({
        id,
        key,
        title: `Title of ${key}`,
        description: 'Text',
        type: 'triage',
        status,
        origin: 'api',
        repositories: [],
        tags: [],
        dod: [],
        pipeline_id: id,
        user_id: '*',
        station,
        auto_approve: false,
        pipeline: buildPipeline(),
        ...times,
      });

    await this.db()
      .insert(runs)
      .values({ ...run, id: buildId, station: 'build', finished: 1 });

    await this.db()
      .insert(pullRequests)
      .values({
        id: randomUUID(),
        ticket_id: id,
        run_id: buildId,
        repository: `grey-mother/${key.toLowerCase()}`,
        number: 1,
        url: `https://github.com/Grey-Mother/${key}/pull/1`,
        merged,
        ...times,
      });

    if (posted)
      await this.db()
        .insert(runs)
        .values({ ...run, id: randomUUID(), station: 'deploy', finished: posted });

    if (gate)
      await this.db()
        .insert(gates)
        .values({ ...times, ...gate, id: randomUUID(), ticket_id: id, status: 'open' });
  }

  async editTicket(key: string, modified: number): Promise<void> {
    await this.db().update(tickets).set({ title: 'Edited', modified }).where(eq(tickets.key, key));
  }

  async addDay(
    row: Pick<DailyReportRow, 'day' | 'status' | 'covered_from' | 'covered_until'> &
      Partial<Pick<DailyReportRow, 'claimed'>>,
  ): Promise<void> {
    await this.db()
      .insert(dailyReports)
      .values({ ...row, created: 0, modified: 0 });
  }

  async listDays(): Promise<DailyReportRow[]> {
    const rows: DailyReportRow[] = await this.db()
      .select()
      .from(dailyReports)
      .orderBy(asc(dailyReports.day));

    return rows;
  }

  private db(): Postgres {
    if (!this.pool) throw new Error('The database of the reports is not created yet');

    const db: Postgres = drizzle(this.pool);

    return db;
  }
}
