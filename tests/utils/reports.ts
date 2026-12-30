import { pullRequests, dailyReports } from '../../src/integrations/postgres/postgres.definitions';
import { tickets, gates, runs } from '../../src/integrations/postgres/postgres.definitions';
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
  // NOTE: its gate, open since `created` unless it has another status
  gate?: { kind: string; created: number; status?: string };
}

export type ReportedDay = Pick<
  DailyReportRow,
  'day' | 'status' | 'covered_from' | 'covered_until'
> &
  Partial<Pick<DailyReportRow, 'claimed'>>;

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

  model(): ReportsModel {
    const model: ReportsModel = new ReportsModel(this.db());

    return model;
  }

  // NOTE: a pod of forge, with a GitHub that has no releases and no summaries
  buildService(slack: Pick<SlackClient, 'post'>): ReportsService {
    const client: object = {
      listReleases: async (): Promise<never[]> => [],
      getPullRequest: async (): Promise<{ body: null }> => ({ body: null }),
    };

    const github: GitHubApps = { of: () => client } as unknown as GitHubApps;
    const service: ReportsService = new ReportsService(this.model(), github, slack as SlackClient);

    return service;
  }

  async addTicket(ticket: ReportedTicket): Promise<void> {
    const id: string = randomUUID();
    const { posted, merged, gate }: ReportedTicket = ticket;

    await this.insertTicket(id, ticket);

    const buildId: string = await this.insertRun(id, 'build', 1);

    await this.insertPullRequest(id, buildId, ticket.key, merged);

    if (posted) await this.insertRun(id, 'deploy', posted);
    if (gate) await this.insertGate(id, gate);
  }

  private async insertTicket(
    id: string,
    { key, status = 'done', station = 'deploy' }: ReportedTicket,
  ): Promise<void> {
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
        created: 0,
        modified: 0,
      });
  }

  private async insertRun(ticket_id: string, station: string, finished: number): Promise<string> {
    const id: string = randomUUID();

    await this.db().insert(runs).values({
      id,
      ticket_id,
      ticket_key: 'GM-1',
      station,
      attempt: 1,
      status: 'succeeded',
      finished,
      created: 0,
      modified: 0,
    });

    return id;
  }

  private async insertPullRequest(
    ticket_id: string,
    run_id: string,
    key: string,
    merged?: number,
  ): Promise<void> {
    await this.db()
      .insert(pullRequests)
      .values({
        id: randomUUID(),
        ticket_id,
        run_id,
        repository: `grey-mother/${key.toLowerCase()}`,
        number: 1,
        url: `https://github.com/Grey-Mother/${key}/pull/1`,
        merged,
        created: 0,
        modified: 0,
      });
  }

  private async insertGate(
    ticket_id: string,
    { kind, created, status = 'open' }: NonNullable<ReportedTicket['gate']>,
  ): Promise<void> {
    await this.db()
      .insert(gates)
      .values({ id: randomUUID(), ticket_id, kind, status, created, modified: created });
  }

  async editTicket(key: string, modified: number): Promise<void> {
    await this.db().update(tickets).set({ title: 'Edited', modified }).where(eq(tickets.key, key));
  }

  async addDay(row: ReportedDay): Promise<void> {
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
