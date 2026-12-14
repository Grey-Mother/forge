import { HealthService } from './health.service';
import { HealthResponse } from './health.types';
import { Context } from 'koa';

export class HealthController {
  private healthService: HealthService = new HealthService();

  async getHealth(ctx: Context): Promise<void> {
    const health: HealthResponse = await this.healthService.getHealth();

    ctx.body = health;
    ctx.status = this.healthService.toStatus(health);
  }
}
