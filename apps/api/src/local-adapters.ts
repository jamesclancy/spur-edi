import { createLocalStackAdapters } from '@spur/adapters-aws';
import {
  createAdapters,
  type LocalAdapterSet,
  type Logger,
  smtpMailerFromEnv,
} from '@spur/adapters-local';
import type { Clock } from '@spur/ports';
import { createInProcessIndexer, type InProcessIndexer } from '@spur/search';

/** The adapters of the local API process and the indexer fed by its tracking store. */
export interface LocalApiAdapters {
  adapters: LocalAdapterSet;
  indexer: InProcessIndexer;
  /** Waits for the indexer and closes the clients. */
  close(): Promise<void>;
}

export interface LocalApiAdapterOptions {
  /**
   * The set's `Clock` (REQ-CON-006): every adapter that reads the time and the indexer use it.
   * Default the system clock. Only in-process callers (tests, the holdout runner) set it; no
   * environment variable does (CR-037 decision point 2).
   */
  clock?: Clock;
}

/**
 * The adapter set of `SPUR_RUNTIME` for the local API process (REQ-ARC-002), with the WP-312
 * in-process indexer on its tracking store, so that API actions are indexed too (section 4 local
 * topology). `local` is the WP-313 set on the compose stack, with the SMTP mailer when
 * `SPUR_SMTP_HOST` is set; `memory` is `pnpm dev:lite`, whose mailer is always the memory one.
 */
export async function createLocalApiAdapters(
  runtime: 'local' | 'memory',
  source: Record<string, string | undefined>,
  logger: Logger,
  options: LocalApiAdapterOptions = {},
): Promise<LocalApiAdapters> {
  const clock = options.clock === undefined ? {} : { clock: options.clock };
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
      ...clock,
      // The indexer never rejects.
      onTrackingChange: (records) => void indexer?.(records),
    });
    const memoryIndexer = indexerOf(adapters);
    indexer = memoryIndexer;
    return { adapters, indexer: memoryIndexer, close: () => memoryIndexer.idle() };
  }
  const set = await createLocalStackAdapters(source, {
    logger,
    ...clock,
    onTrackingChange: (records) => indexer?.(records),
  });
  const localIndexer = indexerOf(set);
  indexer = localIndexer;
  const { close, ...adapters } = set;
  // WP-804: with SPUR_SMTP_* set (pnpm dev sets them for Mailpit) invitation emails go out over
  // SMTP; otherwise the set's memory mailer keeps them.
  const mailer = smtpMailerFromEnv(source, logger) ?? adapters.mailer;
  return {
    adapters: { ...adapters, mailer },
    indexer: localIndexer,
    async close() {
      await localIndexer.idle();
      await close();
    },
  };
}
