// The Lambda-compatible entry (WP-207 AC9, Q-229): `handler(event)` runs the same benchmark as the
// local runner and returns the same JSON. On Lambda the function's own memory is the cap, so the
// measurement runs in the handler's process; the real arm64 Lambda run happens at Gate G6.
import { measure } from './measure.ts';
import { type Launcher, type RunnerDeps, runBenchmark } from './runner.ts';
import { type BenchResult, benchConfigSchema } from './schema.ts';

/** Measures in this process; a Lambda's memory size caps it. */
export const launchInProcess: Launcher = async (config) => ({
  result: await measure(config),
  cappedBy: process.env.AWS_LAMBDA_FUNCTION_MEMORY_SIZE === undefined ? 'none' : 'lambda',
});

export async function handler(event: unknown, deps: RunnerDeps = {}): Promise<BenchResult> {
  const config = benchConfigSchema.parse(event ?? {});
  return runBenchmark(config, { launch: launchInProcess, ...deps });
}
