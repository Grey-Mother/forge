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
    const status: number = this.isOk(health)
      ? HttpStatusCodes.OK
      : HttpStatusCodes.INTERNAL_SERVER_ERROR;

    return status;
  }

  private isOk(health: HealthResponse): boolean {
    const isOk: boolean = health.status === Common.OK;

    return isOk;
  }

  private isHealthy({ status }: DependencyHealth): boolean {
    const isHealthy: boolean = status === Common.HEALTHY;

    return isHealthy;
  }

  private isFulfilled(result: PromiseSettledResult<boolean>): boolean {
    const isFulfilled: boolean = result.status === Common.FULFILLED && result?.value === true;

    return isFulfilled;
  }

  private mapHealthState(name: string, ok: boolean): DependencyHealth {
    const health: DependencyHealth = { name, status: ok ? Common.HEALTHY : Common.UNHEALTHY };

    return health;
  }
}
