import { DependencyHealth, HealthCheck, HealthResponse } from './health.types';
import { Pg } from '../../integrations/postgres';
import { Common } from '../../helpers/constants';

export class HealthService {
  private readonly checks: HealthCheck[] = [{ name: 'postgres', check: () => Pg.health() }];

  async getHealth(): Promise<HealthResponse> {
    const results = await Promise.allSettled(this.checks.map(({ check }) => check()));
    const dependencies: DependencyHealth[] = this.checks.map(({ name }, i) =>
      this.mapHealthState(name, this.isFulfilled(results[i])),
    );

    const isHealthy: boolean = dependencies.every(({ status }) => status === Common.HEALTHY);
    const status: string = isHealthy ? Common.OK : Common.DEGRADED;

    return { status, dependencies };
  }

  private isFulfilled(result: PromiseSettledResult<boolean>): boolean {
    return result.status === 'fulfilled' && result?.value === true;
  }

  private mapHealthState(name: string, ok: boolean): DependencyHealth {
    return { name, status: ok ? Common.HEALTHY : Common.UNHEALTHY };
  }
}
