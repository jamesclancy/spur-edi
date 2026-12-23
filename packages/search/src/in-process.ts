import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import {
  describeFailures,
  errorIdentity,
  type IndexerDeps,
  indexChanges,
  isIndexable,
  type TrackingChangeRecord,
} from './indexer.ts';

export interface InProcessIndexerOptions {
  /** Most records in one bulk call. Default 500. */
  batchSize?: number;
  /** Records queued before `onChange` holds its caller back. Default 10,000. */
  maxQueued?: number;
  /** Tries per record before it is logged and dropped. Default 5. */
  attempts?: number;
  /** Wait before the second try; doubles after each. Default 200 ms. */
  retryDelayMs?: number;
}

/**
 * The `onChange` callback of a local tracking adapter. It queues the records and returns at once.
 * Above `maxQueued` the promise resolves only when the queue is short again, which slows an
 * adapter that awaits it. It never rejects.
 */
export interface InProcessIndexer {
  (records: TrackingChangeRecord[]): Promise<void>;
  /** Resolves when everything queued so far is indexed or dropped (shutdown and tests). */
  idle(): Promise<void>;
}

/** The local stand-in for DynamoDB Streams and the indexer Lambda (section 4, local topology). */
export function createInProcessIndexer(
  deps: IndexerDeps,
  options: InProcessIndexerOptions = {},
): InProcessIndexer {
  const { batchSize = 500, maxQueued = 10_000, attempts = 5, retryDelayMs = 200 } = options;
  const queue: TrackingChangeRecord[] = [];
  let waiting: (() => void)[] = [];
  let running: Promise<void> | undefined;

  async function indexBatch(batch: TrackingChangeRecord[]): Promise<void> {
    let records = batch;
    for (let attempt = 1; ; attempt++) {
      const { failures } = await indexChanges(records, deps);
      if (failures.length === 0) return;
      if (attempt >= attempts) {
        deps.logger.error('index records dropped', {
          dropped: failures.length,
          attempts,
          failures: describeFailures(failures),
        });
        return;
      }
      records = failures.map((f) => f.record);
      await sleep(retryDelayMs * 2 ** (attempt - 1));
    }
  }

  async function drain(): Promise<void> {
    // Leave the write path first; writes of the same turn then share a bulk call.
    await nextTurn();
    while (queue.length > 0) {
      try {
        await indexBatch(queue.splice(0, batchSize));
      } catch (error) {
        deps.logger.error('in-process indexer failed', errorIdentity(error));
      }
      if (queue.length <= maxQueued) {
        for (const release of waiting) release();
        waiting = [];
      }
    }
    running = undefined;
  }

  const onChange = async (records: TrackingChangeRecord[]): Promise<void> => {
    for (const record of records) if (isIndexable(record)) queue.push(record);
    if (queue.length === 0) return;
    running ??= drain();
    if (queue.length > maxQueued) await new Promise<void>((resolve) => waiting.push(resolve));
  };
  const idle = async (): Promise<void> => {
    while (running !== undefined) await running;
  };
  return Object.assign(onChange, { idle });
}
