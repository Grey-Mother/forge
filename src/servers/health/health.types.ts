export interface DependencyHealth {
  name: string;
  status: string;
}

export interface HealthResponse {
  status: string;
  dependencies: DependencyHealth[];
}

export interface HealthCheck {
  name: string;
  check: () => Promise<boolean>;
}
