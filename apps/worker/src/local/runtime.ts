import { resolve } from 'node:path';
import {
  createDocumentClient,
  createDynamoTrackingStore,
  createLocalDynamoClient,
  createLocalStackAdapters,
  parseLocalStackEnv,
} from '@spur/adapters-aws';
import {
  CronScheduleStore,
  createAdapters,
  createMemoryTrackingStore,
  FolderBlobStore,
  type Logger,
  parseAdapterEnv,
} from '@spur/adapters-local';
import { BlobConfigSnapshots } from '@spur/config-compiler';
import type { AdapterSet } from '@spur/ports';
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
  if (runtime === 'memory') {
    const base = createAdapters('memory', source, { logger });
    const env = parseAdapterEnv(source);
    const indexer = indexerFor(base, logger);
    const schedules = new CronScheduleStore({ queue: base.queue, logger });
    const adapters: AdapterSet = {
      ...base,
      blobs: new FolderBlobStore({
        root: resolve(env.SPUR_BLOB_DIR),
        clock: base.clock,
        presignBaseUrl: env.SPUR_PRESIGN_BASE_URL,
      }),
      tracking: createMemoryTrackingStore({
        clock: base.clock,
        // The indexer never rejects.
        onChange: (records) => void indexer(records),
      }),
      schedules,
    };
    return {
      runtime,
      adapters,
      indexer,
      async close() {
        await schedules.close();
        await indexer.idle();
      },
    };
  }

  const set = await createLocalStackAdapters(source, {
    logger,
    ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
  });
  // SPEC-Q-280: the WP-313 set has no change hook, so the tracking store is built again on the same table
  // with one (and the snapshots over it, which keep their version pointer in that table).
  const env = parseLocalStackEnv(source);
  const dynamo = createLocalDynamoClient(env);
  const indexer = indexerFor(set, logger);
  const tracking = createDynamoTrackingStore({
    tableName: env.SPUR_DYNAMODB_TABLE,
    client: createDocumentClient(dynamo),
    clock: set.clock,
    onChange: indexer,
  });
  const { close, ...ports } = set;
  return {
    runtime,
    adapters: {
      ...ports,
      tracking,
      configSnapshots: new BlobConfigSnapshots({ blobs: set.blobs, tracking }),
    },
    indexer,
    async close() {
      await indexer.idle();
      await close();
      dynamo.destroy();
    },
  };
}
