import type { Status } from '@spur/domain';
import type { RunCounts } from '@spur/ports';
import { itemSize } from './codecs/size.ts';
import { type Item, MAX_TRANSACT_BYTES, MAX_TRANSACT_ITEMS } from './item-table.ts';

// The "What is counted" table of CR-031, and how children are batched with their counts.

/** A change to one run's counts; an empty object changes nothing. */
export type CountsDelta = Partial<RunCounts>;

const isPending = (status: Status): boolean => status === 'queued' || status === 'processing';

/** The count of an artifact created with `status`. */
export function createdDelta(status: Status): CountsDelta {
  if (isPending(status)) return { pending: 1 };
  return status === 'ok' || status === 'error' ? { [status]: 1 } : {};
}

/**
 * The count of a status move. `ok` and `error` record what happened in the run, so leaving them
 * lowers nothing; an operator retry is pending work in the run the artifact moves to.
 */
export function movedDelta(from: Status, to: Status): CountsDelta {
  if (isPending(from)) return isPending(to) ? {} : { pending: -1, ...createdDelta(to) };
  return isPending(to) ? { pending: 1 } : {};
}

export function isEmptyDelta(delta: CountsDelta): boolean {
  return Object.keys(delta).length === 0;
}

/** A child ready to be written, with the count it adds to its run. */
export interface CountedChild {
  parentId: string;
  runId: string;
  item: Item;
  delta: CountsDelta;
}

/** The summed counts per run id; runs without a change are absent. */
export function sumByRun(children: readonly CountedChild[]): Map<string, CountsDelta> {
  const sums = new Map<string, CountsDelta>();
  for (const { runId, delta } of children) {
    if (isEmptyDelta(delta)) continue;
    const sum = sums.get(runId) ?? {};
    for (const [name, n] of Object.entries(delta) as [keyof RunCounts, number][]) {
      sum[name] = (sum[name] ?? 0) + n;
    }
    sums.set(runId, sum);
  }
  return sums;
}

/**
 * Bytes of children per transaction. A quarter of DynamoDB's limit stays free, for the request
 * encoding and because stored items that fail their condition count against the same limit.
 */
export const MAX_CHILD_BATCH_BYTES = (MAX_TRANSACT_BYTES / 4) * 3;

/** Splits children, in order, so that each batch and its shard updates fit one transaction. */
export function childBatches(children: readonly CountedChild[]): CountedChild[][] {
  const batches: CountedChild[][] = [];
  let batch: CountedChild[] = [];
  let runs = new Set<string>();
  let bytes = 0;
  for (const child of children) {
    const size = itemSize(child.item);
    const counted = !isEmptyDelta(child.delta);
    const ops = batch.length + 1 + runs.size + (counted && !runs.has(child.runId) ? 1 : 0);
    if (batch.length > 0 && (ops > MAX_TRANSACT_ITEMS || bytes + size > MAX_CHILD_BATCH_BYTES)) {
      batches.push(batch);
      batch = [];
      runs = new Set();
      bytes = 0;
    }
    batch.push(child);
    if (counted) runs.add(child.runId);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}
