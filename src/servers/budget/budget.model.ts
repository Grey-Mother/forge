import { runs } from '../../integrations/postgres/postgres.definitions';
import { Postgres } from '../../integrations/postgres';
import { and, gte, sql, SQL, lt } from 'drizzle-orm';
import * as Types from './budget.types';

// NOTE: numeric sums come back as text; no ticket join, so the runs of deleted tickets count too
const spent: SQL<number> = sql<number>`coalesce(sum(${runs.cost_usd}), 0)`.mapWith(Number);

export class BudgetModel {
  constructor(private readonly db: Postgres) {}

  // NOTE: the cost of the runs that finished in [from, to), a range runs_finished_idx serves
  async sumSpend(from: number, to: number): Promise<number> {
    const where: SQL | undefined = and(gte(runs.finished, from), lt(runs.finished, to));

    const [{ spent_usd }]: Types.Spend[] = await this.db
      .select({ spent_usd: spent })
      .from(runs)
      .where(where);

    return spent_usd;
  }
}
