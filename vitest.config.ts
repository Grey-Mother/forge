import { defineConfig } from 'vitest/config';

/**
 * One config, two projects (run a single suite with `vitest run --project <name>`):
 *  - unit:        fast, isolated; parallel. `pnpm unit-tests`.
 *  - integration: hits a running app (tests/utils/api) and the real Kafka and Postgres from
 *                 `pnpm devstack`; serial (containers/brokers shouldn't contend).
 *                 `pnpm integration-tests`.
 *
 * Split by directory, matching the existing tests/ layout — no files move. env.ts requires every var,
 * so unit tests mock modules that import it rather than relying on a .env being present.
 */
const shared = { globals: true } as const;

export default defineConfig({
  test: {
    projects: [
      {
        test: { ...shared, name: 'unit', include: ['tests/unit/**/*.test.ts'] },
      },
      {
        test: {
          ...shared,
          name: 'integration',
          include: ['tests/integration/**/*.test.ts'],
          pool: 'forks',
          fileParallelism: false,
          maxWorkers: 1,
          testTimeout: 30_000,
          hookTimeout: 30_000,
        },
      },
    ],
  },
});
