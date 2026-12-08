import { HealthService } from './health.service';
import { Common } from '../../helpers/constants';
import { HealthResponse } from './health.types';
import HttpStatusCodes from 'http-status-codes';
import { Context } from 'koa';

export class HealthController {
  private healthService: HealthService = new HealthService();

  async getHealth(ctx: Context): Promise<void> {
    const health: HealthResponse = await this.healthService.getHealth();

    ctx.body = health;
    ctx.status = this.extractStatus(health);
  }

  private extractStatus(health: HealthResponse): number {
    return health.status === Common.OK ? HttpStatusCodes.OK : HttpStatusCodes.INTERNAL_SERVER_ERROR;
  }
}
