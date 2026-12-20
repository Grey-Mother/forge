import { BudgetService } from './budget.service';
import HttpStatusCodes from 'http-status-codes';
import { Budget } from './budget.types';
import { Context } from 'koa';

export class BudgetController {
  constructor(private readonly budgetService: BudgetService) {}

  async getBudget(ctx: Context): Promise<void> {
    const budget: Budget = await this.budgetService.getBudget();

    ctx.body = budget;
    ctx.status = HttpStatusCodes.OK;
  }
}
