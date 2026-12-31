const interval: number = readInterval();

// NOTE: two intervals, as a tick is skipped while the last one runs, plus time for the sweep itself
const SWEPT: number = 2 * interval + 500;

// NOTE: without this check a wait of NaN would last 1 ms, and prove nothing
function readInterval(): number {
  const ms: number = Number(process.env.RUN_SWEEP_INTERVAL);

  if (!Number.isFinite(ms)) {
    throw new Error('RUN_SWEEP_INTERVAL is not a number in .env; rerun ./loadEnv.sh local');
  }

  return ms;
}

// NOTE: long enough for the running forge to have swept
export async function sweep(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, SWEPT));
}
