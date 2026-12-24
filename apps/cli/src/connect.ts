import { createLocalStackAdapters } from '@spur/adapters-aws';
import { createRunFunctions, type LogSink } from '@spur/engine';
import type { RunTarget } from './run.ts';

// The run functions keep their logs to themselves: the command prints what the user needs.
const quiet: LogSink = { info() {}, warn() {}, error() {} };

// SPEC-Q-280: `pnpm dev` only; a `dev:lite` worker cannot be reached from another process.
/**
 * The local stack of `pnpm dev` (SPUR_RUNTIME=local, the WP-313 set), from the environment. The
 * worker that processes the run is the `pnpm dev` one: a `pnpm dev:lite` worker keeps its queue in
 * memory, out of reach of another process.
 */
export async function connectLocalStack(
  env: Record<string, string | undefined> = process.env,
): Promise<RunTarget> {
  const adapters = await createLocalStackAdapters(env, { startTimeoutMs: 10_000 });
  return {
    runs: createRunFunctions({ adapters, log: quiet, metrics: () => {} }),
    tracking: adapters.tracking,
    configSnapshots: adapters.configSnapshots,
    close: () => adapters.close(),
  };
}
