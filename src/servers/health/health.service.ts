import { DependencyHealth, HealthResponse, HealthCheck } from './health.types';
import { Pg } from '../../integrations/postgres';
import { Common } from '../../helpers/constants';
import HttpStatusCodes from 'http-status-codes';

export class HealthService {
  private readonly checks: HealthCheck[] = [{ name: Common.POSTGRES, check: () => Pg.health() }];

  async getHealth(): Promise<HealthResponse> {
    const results: PromiseSettledResult<boolean>[] = await Promise.allSettled(
      this.checks.map(({ check }) => check()),
    );

    const dependencies: DependencyHealth[] = this.checks.map(({ name }, i) =>
      this.mapHealthState(name, this.isFulfilled(results[i])),
    );

    const isHealthy: boolean = dependencies.every((dependency) => this.isHealthy(dependency));
    const status: string = isHealthy ? Common.OK : Common.DEGRADED;

    return { status, dependencies };
  }

  // NOTE: a 500 when a dependency is unhealthy, so the probe fails
  toStatus(health: HealthResponse): number {
    return this.isOk(health) ? HttpStatusCodes.OK : HttpStatusCodes.INTERNAL_SERVER_ERROR;
  }

  private isOk(health: HealthResponse): boolean {
    return health.status === Common.OK;
  }

  private isHealthy({ status }: DependencyHealth): boolean {
    return status === Common.HEALTHY;
  }

  private isFulfilled(result: PromiseSettledResult<boolean>): boolean {
    return result.status === 'fulfilled' && result?.value === true;
  }

  private mapHealthState(name: string, ok: boolean): DependencyHealth {
    return { name, status: ok ? Common.HEALTHY : Common.UNHEALTHY };
  }
}
