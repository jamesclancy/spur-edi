// The Lambda-compatible entry (WP-113, Q-032): `handler(event)` runs the same benchmark as the
// local runner and returns the same JSON, so it can run on a 1,024 MB arm64 Lambda without code
// changes. The event is the benchmark configuration (every field optional); generated inputs go to
// the system temporary directory, /tmp on Lambda. That run happens at Gate G6, not in WP-113.
import { type RunnerDeps, runBenchmark } from './runner.ts';
import { type BenchResult, benchConfigSchema } from './schema.ts';

export async function handler(event: unknown, deps: RunnerDeps = {}): Promise<BenchResult> {
  const config = benchConfigSchema.parse(event ?? {});
  return runBenchmark(config, deps);
}
