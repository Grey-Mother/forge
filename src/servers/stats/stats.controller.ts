import HttpStatusCodes from 'http-status-codes';
import { StatsService } from './stats.service';
import { Stats } from './stats.types';
import { Context } from 'koa';

export class StatsController {
  constructor(private readonly statsService: StatsService) {}

  async getStats(ctx: Context): Promise<void> {
    const stats: Stats = await this.statsService.getStats();

    ctx.body = stats;
    ctx.status = HttpStatusCodes.OK;
  }
}
