import { createLocalStackAdapters } from '@spur/adapters-aws';
import { createAdapters, type LocalAdapterSet, type Logger } from '@spur/adapters-local';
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
  // Assigned once the set exists; building a set makes no tracking change, so the hook never
  // runs before it is.
  let indexer: InProcessIndexer | undefined;
  if (runtime === 'memory') {
    const adapters = createAdapters('memory', source, {
      logger,
      // The indexer never rejects.
      onTrackingChange: (records) => void indexer?.(records),
    });
    const memoryIndexer = indexerOf(adapters);
    indexer = memoryIndexer;
    return { adapters, indexer: memoryIndexer, close: () => memoryIndexer.idle() };
  }
  const set = await createLocalStackAdapters(source, {
    logger,
    onTrackingChange: (records) => indexer?.(records),
  });
  const localIndexer = indexerOf(set);
  indexer = localIndexer;
  const { close, ...adapters } = set;
  return {
    adapters,
    indexer: localIndexer,
    async close() {
      await localIndexer.idle();
      await close();
    },
  };
}
