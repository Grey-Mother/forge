import { tickets, gates, runs } from '../../integrations/postgres/postgres.definitions';
import { isNotNull, isNull, and, gte, sql, SQL, eq, ne, or } from 'drizzle-orm';
import { RunReasons, StatsRange } from '../../helpers/constants';
import { Postgres } from '../../integrations/postgres';
import * as Types from './stats.types';

// NOTE: sums come back as text
const cost: SQL<number> = sql<number>`coalesce(sum(${runs.cost_usd}), 0)`.mapWith(Number);
// NOTE: whole UTC days since the epoch; a literal, as a parameter would make the group by another expression
const day: SQL<number> =
  sql<number>`${runs.finished} / ${sql.raw(String(StatsRange.DAY_MS))}`.mapWith(Number);

const worked: SQL<number> = sql<number>`sum(${runs.finished} - ${runs.started})`.mapWith(Number);
const waited: SQL<number> = sql<number>`sum(${gates.decided} - ${gates.created})`.mapWith(Number);
const total: SQL<number> = sql<number>`count(*)`.mapWith(Number);

export class StatsModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: no ticket join, so the runs of deleted tickets count, as in the budget
  async listDaySpend(from: number): Promise<Types.DayRow[]> {
    const rows: Types.DayRow[] = await this.db
      .select({ day, cost_usd: cost })
      .from(runs)
      .where(gte(runs.finished, from))
      .groupBy(day);

    return rows;
  }

  async countShipped(from: number): Promise<number> {
    const [{ count }]: { count: number }[] = await this.db
      .select({ count: total })
      .from(tickets)
      .where(this.isShipped(from));

    return count;
  }

  // NOTE: a run that timed out has the sweep's time as its end, so how long it worked is not known
  async listAgentTimes(from: number): Promise<Types.TimeRow[]> {
    const inTime: SQL | undefined = or(isNull(runs.reason), ne(runs.reason, RunReasons.TIMEOUT));
    const rows: Types.TimeRow[] = await this.db
      .select({ name: runs.station, total_ms: worked })
      .from(runs)
      .innerJoin(tickets, eq(tickets.id, runs.ticket_id))
      .where(and(this.isShipped(from), isNotNull(runs.started), isNotNull(runs.finished), inTime))
      .groupBy(runs.station);

    return rows;
  }

  async listPersonTimes(from: number): Promise<Types.TimeRow[]> {
    const rows: Types.TimeRow[] = await this.db
      .select({ name: gates.kind, total_ms: waited })
      .from(gates)
      .innerJoin(tickets, eq(tickets.id, gates.ticket_id))
      .where(and(this.isShipped(from), isNotNull(gates.decided)))
      .groupBy(gates.kind);

    return rows;
  }

  // NOTE: modified is when it shipped: a done ticket takes only a new rank, which leaves modified alone
  private isShipped(from: number): SQL | undefined {
    const shipped: SQL | undefined = and(eq(tickets.status, 'done'), gte(tickets.modified, from));

    return shipped;
  }
}
