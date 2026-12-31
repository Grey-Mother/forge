import { readdirSync } from 'fs';

const WORKER_ENV_FILE: RegExp = /^\.env\.worker-\d+$/;

// NOTE: written by scripts/devstack.sh, with the settings of the worker's own forge
export function workerEnvFile(id: number): string {
  const file: string = `.env.worker-${id}`;

  return file;
}

// NOTE: one worker per forge that devstack started, or one for the forge a developer starts by hand
export function countWorkers(directory: string): number {
  const files: string[] = readdirSync(directory).filter((name) => WORKER_ENV_FILE.test(name));
  const count: number = Math.max(files.length, 1);

  return count;
}
