import { resolve } from 'node:path';
import { createLocalStackAdapters } from '@spur/adapters-aws';
import {
  CronScheduleStore,
  createAdapters,
  FolderBlobStore,
  type Logger,
  parseAdapterEnv,
} from '@spur/adapters-local';
import type { AdapterSet, Clock } from '@spur/ports';
import { createInProcessIndexer, type InProcessIndexer } from '@spur/search';

/** The adapters of one local process and the indexer fed by its tracking store. */
export interface LocalRuntime {
  runtime: 'local' | 'memory';
  adapters: AdapterSet;
  /** Section 4 local topology: tracking changes reach the indexer in-process. */
  indexer: InProcessIndexer;
  /** Stops the schedules, waits for the indexer and closes the clients. Stop consumers first. */
  close(): Promise<void>;
}

export interface LocalRuntimeOptions {
  logger: Logger;
  /** How long each compose service has to answer at start (`local`). Default 30 s. */
  startTimeoutMs?: number;
  /**
   * The runtime's `Clock` (REQ-CON-006): every adapter that reads the time and the indexer use it.
   * Default the system clock. Only in-process callers (tests, the holdout runner) set it; no
   * environment variable does (CR-037 decision point 2).
   */
  clock?: Clock;
}

function indexerFor(adapters: Pick<AdapterSet, 'search' | 'clock'>, logger: Logger) {
  return createInProcessIndexer({
    search: adapters.search,
    clock: adapters.clock,
    // Index lag is a CloudWatch metric of the AWS indexer; locally there is nothing to read it.
    metrics: { emit() {} },
    logger,
  });
}

/**
 * The adapter set of `SPUR_RUNTIME` for a process on a laptop (REQ-ARC-002, section 4 local
 * topology), with the WP-312 in-process indexer on its tracking store:
 * - `local` (`pnpm dev`): the WP-313 set on the compose stack. It fails at start naming every
 *   service that did not answer.
 * - `memory` (`pnpm dev:lite`): memory tracking, search and queue, a folder as blob store
 *   (`SPUR_BLOB_DIR`) and node-cron schedules.
 */
export async function buildLocalRuntime(
  runtime: 'local' | 'memory',
  source: Record<string, string | undefined>,
  options: LocalRuntimeOptions,
): Promise<LocalRuntime> {
  const { logger } = options;
  const clock = options.clock === undefined ? {} : { clock: options.clock };
  // Assigned once the set exists; building a set makes no tracking change, so the hook never
  // runs before it is.
  let indexer: InProcessIndexer | undefined;
  if (runtime === 'memory') {
    const base = createAdapters('memory', source, {
      logger,
      ...clock,
      // The indexer never rejects.
      onTrackingChange: (records) => void indexer?.(records),
    });
    const env = parseAdapterEnv(source);
    const memoryIndexer = indexerFor(base, logger);
    indexer = memoryIndexer;
    const schedules = new CronScheduleStore({ queue: base.queue, logger, ...clock });
    const adapters: AdapterSet = {
      ...base,
      blobs: new FolderBlobStore({
        root: resolve(env.SPUR_BLOB_DIR),
        clock: base.clock,
        presignBaseUrl: env.SPUR_PRESIGN_BASE_URL,
      }),
      schedules,
    };
    return {
      runtime,
      adapters,
      indexer: memoryIndexer,
      async close() {
        await schedules.close();
        await memoryIndexer.idle();
      },
    };
  }

  const set = await createLocalStackAdapters(source, {
    logger,
    ...clock,
    ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
    onTrackingChange: (records) => indexer?.(records),
  });
  const localIndexer = indexerFor(set, logger);
  indexer = localIndexer;
  const { close, ...adapters } = set;
  return {
    runtime,
    adapters,
    indexer: localIndexer,
    async close() {
      await localIndexer.idle();
      await close();
    },
  };
}
