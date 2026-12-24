import { SpurError } from '@spur/domain';
import type { IndexName, ItemKey } from './keys.ts';

// The minimal table interface the TrackingStore logic is written against. Adapters supply it:
// MemoryItemTable (packages/adapters-local) and DynamoItemTable (packages/adapters-aws). Both
// follow DynamoDB semantics: conditional writes, ADD, all-or-nothing transactions, sparse indexes.

/** An attribute value: the JSON-like subset of DynamoDB types the store uses. */
export type AttributeValue =
  string | number | bigint | boolean | null | AttributeValue[] | { [name: string]: AttributeValue };

/** One stored item. Always carries `PK` and `SK`. */
export type Item = { [name: string]: AttributeValue };

export type Comparator = '=' | '<>' | '<' | '<=' | '>' | '>=';

/** Condition over top-level attributes of the item as stored before the write. */
export type Condition =
  | { exists: string }
  | { notExists: string }
  | { attr: string; op: Comparator; value: string | number | bigint | boolean }
  | { and: Condition[] }
  | { or: Condition[] };

/** An update on top-level attributes. Applied to an empty item when the key does not exist. */
export interface Update {
  set?: Item;
  /** Atomic numeric ADD; a missing attribute counts as 0. */
  add?: Record<string, number | bigint>;
  remove?: string[];
}

/** Opaque position to continue a query or scan from; an adapter returns and accepts it. */
export type StartKey = Item;

export interface Page<T> {
  items: T[];
  lastKey?: StartKey;
}

export interface QueryRequest {
  pk: string;
  skPrefix?: string;
  limit: number;
  startKey?: StartKey;
}

export interface IndexQueryRequest {
  index: IndexName;
  pk: string;
  /** Only items whose index sort key is strictly below this value. */
  skBelow?: string;
  /** Only items whose index sort key is at or above this value. */
  skAtLeast?: string;
  /** Descending index sort-key order instead of ascending. */
  descending?: boolean;
  limit: number;
  startKey?: StartKey;
}

export interface ScanPrefixRequest {
  pkPrefix: string;
  sk: string;
  limit: number;
  startKey?: StartKey;
}

export type TransactOp =
  | { put: Item; condition?: Condition }
  | { update: ItemKey; changes: Update; condition?: Condition }
  | { delete: ItemKey; condition?: Condition }
  | { check: ItemKey; condition: Condition };

/** Most items in one transaction (DynamoDB TransactWriteItems). */
export const MAX_TRANSACT_ITEMS = 100;
/** Most bytes in one transaction request (DynamoDB TransactWriteItems). */
export const MAX_TRANSACT_BYTES = 4 * 1024 * 1024;
/** Most puts in one batch write (DynamoDB BatchWriteItem). */
export const MAX_BATCH_ITEMS = 25;

export interface ItemTable {
  get(key: ItemKey): Promise<Item | null>;
  /**
   * Reads up to MAX_TRANSACT_ITEMS items as one consistent snapshot, in the order of `keys`.
   * Throws `transactionCanceled(reasons)` when a write is in progress on one of them.
   */
  transactGet(keys: ItemKey[]): Promise<(Item | null)[]>;
  /**
   * Throws `conditionFailed()` when `condition` does not hold. `put`, `update` and `delete` throw
   * `writeConflict()` when a transaction is in progress on the item.
   */
  put(item: Item, condition?: Condition): Promise<void>;
  /** Returns the item after the update (ALL_NEW). Throws `conditionFailed()`. */
  update(key: ItemKey, changes: Update, condition?: Condition): Promise<Item>;
  /** Throws `conditionFailed()`; deleting a missing item is not an error. */
  delete(key: ItemKey, condition?: Condition): Promise<void>;
  /** Items of one partition in ascending sort-key order, optionally with a sort-key prefix. */
  query(request: QueryRequest): Promise<Page<Item>>;
  /** Items of one index partition in index sort-key order, ascending unless `descending`. */
  queryIndex(request: IndexQueryRequest): Promise<Page<Item>>;
  /** Unconditional puts, at most MAX_BATCH_ITEMS; retries unprocessed items itself. */
  batchWrite(items: Item[]): Promise<void>;
  /** All or nothing, at most MAX_TRANSACT_ITEMS. Throws `transactionCanceled(reasons)`. */
  transact(ops: TransactOp[]): Promise<void>;
  /**
   * Items whose PK starts with `pkPrefix` and whose SK equals `sk`, in no set order. A full
   * table scan: admin reads only (SPEC-Q-024).
   */
  scanPrefix(request: ScanPrefixRequest): Promise<Page<Item>>;
}

/** Cancellation reason codes, as DynamoDB reports them per transaction item. */
export type CancellationReason = 'None' | 'ConditionalCheckFailed' | (string & {});

export function conditionFailed(): SpurError {
  return new SpurError('CONFLICT', 'Tracking item condition failed', {
    details: { reason: 'condition' },
  });
}

export function transactionCanceled(reasons: CancellationReason[]): SpurError {
  return new SpurError('CONFLICT', 'Tracking transaction canceled', {
    details: { reason: 'transaction', cancellationReasons: reasons },
  });
}

/** A plain write met a transaction in progress on its item; nothing was written. */
export function writeConflict(): SpurError {
  return new SpurError('INTERNAL', 'Tracking item is in use by a transaction', {
    details: { reason: 'writeConflict' },
  });
}

export function isWriteConflict(error: unknown): boolean {
  return error instanceof SpurError && error.details?.reason === 'writeConflict';
}

export function isConditionFailed(error: unknown): boolean {
  return (
    error instanceof SpurError && error.code === 'CONFLICT' && error.details?.reason === 'condition'
  );
}

/** The per-item reasons of a canceled transaction, or undefined for any other error. */
export function cancellationReasons(error: unknown): CancellationReason[] | undefined {
  if (!(error instanceof SpurError) || error.details?.reason !== 'transaction') return undefined;
  const reasons = error.details.cancellationReasons;
  return Array.isArray(reasons) ? (reasons as CancellationReason[]) : undefined;
}

export function tooManyItems(kind: string, count: number, max: number): SpurError {
  return new SpurError('CONFIG_INVALID', `A ${kind} holds at most ${max} items (got ${count})`, {
    details: { kind, count, max },
  });
}
