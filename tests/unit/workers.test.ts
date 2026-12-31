import { countWorkers, workerEnvFile } from '../utils/workers';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

describe('The workers of the integration tests', function () {
  let directory: string;

  beforeEach(function () {
    const parent: string = tmpdir();
    const prefix: string = join(parent, 'forge-workers-');

    directory = mkdtempSync(prefix);
  });

  afterEach(function () {
    rmSync(directory, { recursive: true });
  });

  it.each([
    { name: 'no env file', files: [], count: 1 },
    { name: 'no worker file', files: ['.env', '.env.example', '.env.worker-x'], count: 1 },
    {
      name: 'four worker files',
      files: ['.env', '.env.worker-1', '.env.worker-2', '.env.worker-3', '.env.worker-4'],
      count: 4,
    },
  ])('should be $count with $name', function ({ files, count }) {
    files.forEach((file) => {
      const path: string = join(directory, file);

      writeFileSync(path, '');
    });

    const workers: number = countWorkers(directory);

    expect(workers).toBe(count);
  });

  it('should each read an env file of their own', function () {
    const file: string = workerEnvFile(2);

    expect(file).toBe('.env.worker-2');
  });
});
