import { createRunFunctions, type LogSink } from '@spur/engine';
import { buildLocalRuntime, type LocalRuntime } from '@spur/worker/local';
import type { RunTarget } from './run.ts';

// The run functions keep their logs to themselves: the command prints what the user needs.
const quiet: LogSink = { info() {}, warn() {}, error() {} };

/**
 * `spur run` over one local runtime. The runtime's tracking store feeds its in-process indexer
 * (section 4 local topology), so the manual run and the inbound file that `submitInbound` writes
 * in this process reach the search index too; `close()` waits for the indexer before it returns.
 */
export function runTargetOf(runtime: LocalRuntime): RunTarget {
  const { adapters } = runtime;
  return {
    runs: createRunFunctions({ adapters, log: quiet, metrics: () => {} }),
    tracking: adapters.tracking,
    configSnapshots: adapters.configSnapshots,
    close: () => runtime.close(),
  };
}

// SPEC-Q-280: `pnpm dev` only; a `dev:lite` worker cannot be reached from another process.
/**
 * The local stack of `pnpm dev` (SPUR_RUNTIME=local, the WP-313 set with the in-process indexer),
 * from the environment. The worker that processes the run is the `pnpm dev` one: a
 * `pnpm dev:lite` worker keeps its queue in memory, out of reach of another process.
 */
export async function connectLocalStack(
  env: Record<string, string | undefined> = process.env,
): Promise<RunTarget> {
  const runtime = await buildLocalRuntime('local', env, { logger: quiet, startTimeoutMs: 10_000 });
  return runTargetOf(runtime);
}
