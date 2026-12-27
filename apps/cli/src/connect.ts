import { createAwsS3ClientFactory } from '@spur/adapters-aws';
import { SpurError } from '@spur/domain';
import { createRunFunctions, type LogSink } from '@spur/engine';
import {
  buildLocalChannelRegistry,
  buildLocalRuntime,
  type LocalRuntime,
  localWorkerEnvSchema,
  prepareAs2StubRoot,
} from '@spur/worker/local';
import { type RunTarget, stderrWarnings } from './run.ts';

// The run functions keep their logs to themselves: the command prints what the user needs.
const quiet: LogSink = { info() {}, warn() {}, error() {} };

export interface RunTargetOptions {
  /** A writable AS2 stub root (`prepareAs2StubRoot`); absent, an `as2`-fed route is refused. */
  as2StubRoot?: string | undefined;
}

/**
 * `spur run` over one local runtime. The runtime's tracking store feeds its in-process indexer
 * (section 4 local topology), so the manual run and the inbound file that `submitInbound` writes
 * in this process reach the search index too; `close()` waits for the indexer before it returns.
 * The channel registry is the one the local worker of the same runtime builds, AS2 stub included,
 * so `runRoute` refuses a route exactly when that worker could not poll it (Q-302 point 1).
 */
export function runTargetOf(runtime: LocalRuntime, options: RunTargetOptions = {}): RunTarget {
  const { adapters } = runtime;
  const s3 = createAwsS3ClientFactory();
  const channels = buildLocalChannelRegistry(runtime.runtime, s3, {
    adapters,
    as2StubRoot: options.as2StubRoot,
  });
  return {
    runs: createRunFunctions({ adapters, channels, log: quiet, metrics: () => {} }),
    tracking: adapters.tracking,
    configSnapshots: adapters.configSnapshots,
    close: async () => {
      s3.destroy();
      await runtime.close();
    },
  };
}

const stubEnvSchema = localWorkerEnvSchema.pick({ SPUR_AS2_STUB_DIR: true });

/**
 * `runTargetOf` with the AS2 stub folder of `SPUR_AS2_STUB_DIR`, read with the worker's schema
 * and default and prepared with the worker's helper (WP-310d, REQ-CH-010). A stub folder that
 * cannot be used is logged as `worker.as2_stub_unavailable`, as the worker logs it, and every
 * other channel type still runs.
 */
export async function localRunTarget(
  runtime: LocalRuntime,
  env: Record<string, string | undefined>,
  log: LogSink,
): Promise<RunTarget> {
  const parsed = stubEnvSchema.safeParse(env);
  if (!parsed.success) {
    // The variable only: its value is a path.
    throw new SpurError('CONFIG_INVALID', 'SPUR_AS2_STUB_DIR must be a folder path', {
      details: { variable: 'SPUR_AS2_STUB_DIR' },
    });
  }
  const as2StubRoot = await prepareAs2StubRoot(parsed.data.SPUR_AS2_STUB_DIR, log);
  return runTargetOf(runtime, { as2StubRoot });
}

export interface ConnectDeps {
  /** Default `buildLocalRuntime`; a test passes a runtime of its own. */
  buildRuntime?: (env: Record<string, string | undefined>) => Promise<LocalRuntime>;
}

const localRuntime = (env: Record<string, string | undefined>): Promise<LocalRuntime> =>
  buildLocalRuntime('local', env, { logger: quiet, startTimeoutMs: 10_000 });

// SPEC-Q-280: `pnpm dev` only; a `dev:lite` worker cannot be reached from another process.
/**
 * The local stack of `pnpm dev` (SPUR_RUNTIME=local, the WP-313 set with the in-process indexer),
 * from the environment. The worker that processes the run is the `pnpm dev` one: a
 * `pnpm dev:lite` worker keeps its queue in memory, out of reach of another process. When a
 * step after the runtime opened fails, the runtime is closed before the error is thrown.
 */
export async function connectLocalStack(
  env: Record<string, string | undefined> = process.env,
  log: LogSink = stderrWarnings((text) => process.stderr.write(text), false),
  deps: ConnectDeps = {},
): Promise<RunTarget> {
  const runtime = await (deps.buildRuntime ?? localRuntime)(env);
  try {
    return await localRunTarget(runtime, env, log);
  } catch (error) {
    await runtime.close();
    throw error;
  }
}
