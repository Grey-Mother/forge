import { workerEnvFile } from './workers';
import dotenv from 'dotenv';

// NOTE: the setup file of the integration project: points the worker at its own forge before a test file loads

const id: number = Number(process.env.VITEST_POOL_ID);
const path: string = workerEnvFile(id);

// NOTE: override, since GitHub Actions sets GITHUB_API_URL to the real GitHub on every runner
dotenv.config({ path: `.env`, quiet: true, override: true });

const { error }: dotenv.DotenvConfigOutput = dotenv.config({ path, quiet: true, override: true });

// NOTE: without its file a second worker would share the first one's forge
if (error && !isFirst(id)) {
  throw new Error(`Worker ${id} has no forge: ${path} is missing; rerun pnpm devstack`, {
    cause: error,
  });
}

function isFirst(worker: number): boolean {
  const first: boolean = worker === 1;

  return first;
}
