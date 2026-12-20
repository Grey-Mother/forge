import { Database, Budgets } from '../../helpers/constants';
import { BudgetModel } from './budget.model';
import { env } from '../../helpers/env';
import * as Types from './budget.types';

// NOTE: a soft limit: a run's cost is known only once it ends, so runs already going can pass it
export class BudgetService {
  // NOTE: when this process started, the latest a held requested run's timeout counts from
  private readonly started: number = Date.now();

  constructor(private readonly budgetModel: BudgetModel) {}

  async getBudget(now: number = Date.now()): Promise<Types.Budget> {
    const month: Types.Month = this.toMonth(now);
    const spent_usd: number = await this.budgetModel.sumSpend(month.start, month.end);
    const allowed: boolean = this.isAllowed(spent_usd);
    const monthly: Types.MonthlyLimit = this.toMonthlyLimit(spent_usd);
    const ticket_cap_usd: number | undefined = env.BUDGET_TICKET_CAP_USD;

    const budget: Types.Budget = {
      month: month.name,
      spent_usd,
      allowed,
      ...monthly,
      ...(this.isSet(ticket_cap_usd) && { ticket_cap_usd }),
    };

    return budget;
  }

  // NOTE: with a monthly limit, requested runs wait while it is used up and for RUN_REQUESTED_TIMEOUT after the month or this process starts, so their timeout counts from when there was room
  async isHeld(now: number): Promise<boolean> {
    if (!this.isSet(env.BUDGET_MONTHLY_USD)) return false;

    const { start }: Types.Month = this.toMonth(now);
    const since: number = Math.max(start, this.started);
    const counting: boolean = this.isWithinTimeout(now, since);

    if (counting) return true;

    const { allowed }: Types.Budget = await this.getBudget(now);
    const held: boolean = !allowed;

    return held;
  }

  private isAllowed(spent: number): boolean {
    const monthly: number | undefined = env.BUDGET_MONTHLY_USD;
    const allowed: boolean = !this.isSet(monthly) || spent < monthly;

    return allowed;
  }

  private toMonthlyLimit(spent: number): Types.MonthlyLimit {
    const monthly_usd: number | undefined = env.BUDGET_MONTHLY_USD;

    if (!this.isSet(monthly_usd)) return {};

    const remaining_usd: number = this.toRemaining(monthly_usd, spent);
    const limit: Types.MonthlyLimit = { monthly_usd, remaining_usd };

    return limit;
  }

  // NOTE: rounded to the cost's scale, so a float difference such as 0.30000000000000004 never reaches the body
  private toRemaining(monthly: number, spent: number): number {
    const left: number = Number((monthly - spent).toFixed(Database.COST_USD.scale));
    const remaining: number = Math.max(Budgets.NO_REMAINING_USD, left);

    return remaining;
  }

  private toMonth(now: number): Types.Month {
    const date: Date = new Date(now);
    const year: number = date.getUTCFullYear();
    const index: number = date.getUTCMonth();
    const start: number = Date.UTC(year, index, Budgets.FIRST_DAY);
    // NOTE: Date.UTC carries month 12 into January of the next year
    const end: number = Date.UTC(year, index + Budgets.NEXT_MONTH, Budgets.FIRST_DAY);
    const name: string = date.toISOString().slice(0, Budgets.MONTH_NAME_LENGTH);
    const month: Types.Month = { name, start, end };

    return month;
  }

  private isWithinTimeout(now: number, since: number): boolean {
    const within: boolean = now - since < env.RUN_REQUESTED_TIMEOUT;

    return within;
  }

  private isSet(limit: number | undefined): limit is number {
    const isSet: boolean = limit !== undefined;

    return isSet;
  }
}
