import {
  createDocumentClient,
  createDynamoTrackingStore,
  createLocalDynamoClient,
  createLocalStackAdapters,
  parseLocalStackEnv,
} from '@spur/adapters-aws';
import {
  createAdapters,
  createMemoryTrackingStore,
  type LocalAdapterSet,
  type Logger,
} from '@spur/adapters-local';
import { BlobConfigSnapshots } from '@spur/config-compiler';
import { createInProcessIndexer, type InProcessIndexer } from '@spur/search';

/** The adapters of the local API process and the indexer fed by its tracking store. */
export interface LocalApiAdapters {
  adapters: LocalAdapterSet;
  indexer: InProcessIndexer;
  /** Waits for the indexer and closes the clients. */
  close(): Promise<void>;
}

/**
 * The adapter set of `SPUR_RUNTIME` for the local API process (REQ-ARC-002), with the WP-312
 * in-process indexer on its tracking store, so that API actions are indexed too (section 4 local
 * topology). `local` is the WP-313 set on the compose stack; `memory` is `pnpm dev:lite`.
 */
export async function createLocalApiAdapters(
  runtime: 'local' | 'memory',
  source: Record<string, string | undefined>,
  logger: Logger,
): Promise<LocalApiAdapters> {
  const indexerOf = (adapters: Pick<LocalAdapterSet, 'search' | 'clock'>) =>
    createInProcessIndexer({
      search: adapters.search,
      clock: adapters.clock,
      // Index lag is a CloudWatch metric of the AWS indexer; locally nothing reads it.
      metrics: { emit() {} },
      logger,
    });
  if (runtime === 'memory') {
    const base = createAdapters('memory', source, { logger });
    const indexer = indexerOf(base);
    const tracking = createMemoryTrackingStore({
      clock: base.clock,
      // The indexer never rejects.
      onChange: (records) => void indexer(records),
    });
    return { adapters: { ...base, tracking }, indexer, close: () => indexer.idle() };
  }
  const set = await createLocalStackAdapters(source, { logger });
  // SPEC-Q-280: the WP-313 set has no change hook, so the tracking store is built again on the same table
  // with one, and the snapshots over it.
  const env = parseLocalStackEnv(source);
  const dynamo = createLocalDynamoClient(env);
  const indexer = indexerOf(set);
  const tracking = createDynamoTrackingStore({
    tableName: env.SPUR_DYNAMODB_TABLE,
    client: createDocumentClient(dynamo),
    clock: set.clock,
    onChange: indexer,
  });
  const { close, ...ports } = set;
  return {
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
