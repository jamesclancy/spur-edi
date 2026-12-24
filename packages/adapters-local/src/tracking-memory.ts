import { SpurError } from '@spur/domain';
import type { Clock, TrackingStore } from '@spur/ports';
import {
  type AttributeValue,
  type CancellationReason,
  type Condition,
  conditionFailed,
  createTrackingStore,
  type IndexQueryRequest,
  type Item,
  type ItemKey,
  type ItemTable,
  indexDefinition,
  MAX_BATCH_ITEMS,
  MAX_TRANSACT_ITEMS,
  type Page,
  type QueryRequest,
  type Retention,
  type ScanPrefixRequest,
  TRACKING_TABLE,
  type TransactOp,
  tooManyItems,
  transactionCanceled,
  type Update,
} from '@spur/tracking';
import { SystemClock } from './clock.ts';

/** A change to one item, shaped like a DynamoDB Streams record with new and old images. */
export interface TrackingChangeRecord {
  eventName: 'INSERT' | 'MODIFY' | 'REMOVE';
  keys: ItemKey;
  oldImage?: Item;
  newImage?: Item;
}

export interface MemoryItemTableOptions {
  /** Drives TTL: an item whose `ttl` (epoch seconds) has passed is gone. */
  clock?: Clock;
  /** Receives the records of each committed write, for the in-process indexer (section 4). */
  onChange?: (records: TrackingChangeRecord[]) => void;
}

type Num = number | bigint;
const isNum = (v: unknown): v is Num => typeof v === 'number' || typeof v === 'bigint';

function compareNum(a: Num, b: Num): number {
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    if (Number.isInteger(Number(a)) && Number.isInteger(Number(b))) {
      const x = BigInt(a);
      const y = BigInt(b);
      return x < y ? -1 : x > y ? 1 : 0;
    }
  }
  const x = Number(a);
  const y = Number(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Order of two scalars of the same DynamoDB type, or undefined when the types differ. */
function compare(a: AttributeValue | undefined, b: AttributeValue): number | undefined {
  if (isNum(a) && isNum(b)) return compareNum(a, b);
  if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : undefined;
  return undefined;
}

function addNum(a: AttributeValue | undefined, b: Num): Num {
  const base = a === undefined ? 0 : a;
  if (!isNum(base)) {
    throw new SpurError('INTERNAL', 'ADD needs a numeric attribute', { details: {} });
  }
  if (typeof base === 'bigint' || typeof b === 'bigint') return BigInt(base) + BigInt(b);
  return base + b;
}

/** Evaluates a condition against the item as stored (undefined when there is none). */
export function evaluateCondition(item: Item | undefined, condition: Condition): boolean {
  if ('and' in condition) return condition.and.every((c) => evaluateCondition(item, c));
  if ('or' in condition) return condition.or.some((c) => evaluateCondition(item, c));
  if ('exists' in condition) return item?.[condition.exists] !== undefined;
  if ('notExists' in condition) return item?.[condition.notExists] === undefined;
  const order = compare(item?.[condition.attr], condition.value);
  if (order === undefined) return condition.op === '<>';
  switch (condition.op) {
    case '=':
      return order === 0;
    case '<>':
      return order !== 0;
    case '<':
      return order < 0;
    case '<=':
      return order <= 0;
    case '>':
      return order > 0;
    case '>=':
      return order >= 0;
  }
}

function applyUpdate(key: ItemKey, existing: Item | undefined, changes: Update): Item {
  const next: Item =
    existing === undefined ? { PK: key.PK, SK: key.SK } : structuredClone(existing);
  for (const [name, value] of Object.entries(changes.set ?? {}))
    next[name] = structuredClone(value);
  for (const [name, value] of Object.entries(changes.add ?? {}))
    next[name] = addNum(next[name], value);
  for (const name of changes.remove ?? []) delete next[name];
  next.PK = key.PK;
  next.SK = key.SK;
  return next;
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function keyOf(item: Item): ItemKey {
  if (typeof item.PK !== 'string' || typeof item.SK !== 'string' || !item.PK || !item.SK) {
    throw new SpurError('INTERNAL', 'A tracking item needs string PK and SK', { details: {} });
  }
  return { PK: item.PK, SK: item.SK };
}

/**
 * In-process ItemTable with DynamoDB semantics: conditional writes fail with CONFLICT, ADD is
 * atomic, transactions are all-or-nothing with per-item cancellation reasons, indexes are sparse,
 * and items past their `ttl` are invisible (by the given clock). Each call yields once before it
 * runs and then runs to completion, so concurrent calls interleave per call, as on DynamoDB.
 */
export class MemoryItemTable implements ItemTable {
  readonly #partitions = new Map<string, Map<string, Item>>();
  readonly #clock: Clock;
  readonly #onChange: ((records: TrackingChangeRecord[]) => void) | undefined;

  constructor(options: MemoryItemTableOptions = {}) {
    this.#clock = options.clock ?? new SystemClock();
    this.#onChange = options.onChange;
  }

  /** Number of live items, for tests. */
  get size(): number {
    let n = 0;
    for (const p of this.#partitions.values()) {
      for (const item of p.values()) if (!this.#expired(item)) n++;
    }
    return n;
  }

  #expired(item: Item): boolean {
    const ttl = item[TRACKING_TABLE.ttlAttribute];
    return isNum(ttl) && Number(ttl) <= Math.floor(this.#clock.now().getTime() / 1000);
  }

  /** The live item at `key`; an expired one is removed first, as TTL deletion would. */
  #read(key: ItemKey, records: TrackingChangeRecord[]): Item | undefined {
    const item = this.#partitions.get(key.PK)?.get(key.SK);
    if (item === undefined) return undefined;
    if (!this.#expired(item)) return item;
    this.#partitions.get(key.PK)?.delete(key.SK);
    records.push({ eventName: 'REMOVE', keys: key, oldImage: structuredClone(item) });
    return undefined;
  }

  #write(key: ItemKey, next: Item | undefined, records: TrackingChangeRecord[]): void {
    const old = this.#partitions.get(key.PK)?.get(key.SK);
    if (next === undefined) {
      if (old === undefined) return;
      this.#partitions.get(key.PK)?.delete(key.SK);
      records.push({ eventName: 'REMOVE', keys: key, oldImage: structuredClone(old) });
      return;
    }
    let partition = this.#partitions.get(key.PK);
    if (partition === undefined) {
      partition = new Map();
      this.#partitions.set(key.PK, partition);
    }
    const stored = structuredClone(next);
    partition.set(key.SK, stored);
    records.push({
      eventName: old === undefined ? 'INSERT' : 'MODIFY',
      keys: key,
      ...(old === undefined ? {} : { oldImage: structuredClone(old) }),
      newImage: structuredClone(stored),
    });
  }

  #emit(records: TrackingChangeRecord[]): void {
    if (records.length > 0) this.#onChange?.(records);
  }

  #check(existing: Item | undefined, condition: Condition | undefined): void {
    if (condition !== undefined && !evaluateCondition(existing, condition)) throw conditionFailed();
  }

  async get(key: ItemKey): Promise<Item | null> {
    await tick();
    const records: TrackingChangeRecord[] = [];
    const item = this.#read(key, records);
    this.#emit(records);
    return item === undefined ? null : structuredClone(item);
  }

  /** One tick, then a synchronous read of every key: atomic like `transact`. */
  async transactGet(keys: ItemKey[]): Promise<(Item | null)[]> {
    await tick();
    if (keys.length > MAX_TRANSACT_ITEMS) {
      throw tooManyItems('transaction', keys.length, MAX_TRANSACT_ITEMS);
    }
    const records: TrackingChangeRecord[] = [];
    const items = keys.map((key) => structuredClone(this.#read(key, records) ?? null));
    this.#emit(records);
    return items;
  }

  async put(item: Item, condition?: Condition): Promise<void> {
    await tick();
    const key = keyOf(item);
    const records: TrackingChangeRecord[] = [];
    try {
      this.#check(this.#read(key, records), condition);
      this.#write(key, item, records);
    } finally {
      this.#emit(records);
    }
  }

  async update(key: ItemKey, changes: Update, condition?: Condition): Promise<Item> {
    await tick();
    const records: TrackingChangeRecord[] = [];
    try {
      const existing = this.#read(key, records);
      this.#check(existing, condition);
      const next = applyUpdate(key, existing, changes);
      this.#write(key, next, records);
      return structuredClone(next);
    } finally {
      this.#emit(records);
    }
  }

  async delete(key: ItemKey, condition?: Condition): Promise<void> {
    await tick();
    const records: TrackingChangeRecord[] = [];
    try {
      this.#check(this.#read(key, records), condition);
      this.#write(key, undefined, records);
    } finally {
      this.#emit(records);
    }
  }

  async query(request: QueryRequest): Promise<Page<Item>> {
    await tick();
    const prefix = request.skPrefix ?? '';
    const after = typeof request.startKey?.SK === 'string' ? request.startKey.SK : undefined;
    const partition = this.#partitions.get(request.pk) ?? new Map<string, Item>();
    const matches = [...partition.values()]
      .filter((i) => !this.#expired(i))
      .filter((i) => (i.SK as string).startsWith(prefix))
      .filter((i) => after === undefined || (i.SK as string) > after)
      .sort((a, b) => ((a.SK as string) < (b.SK as string) ? -1 : 1));
    return this.#pageOf(matches, request.limit, (i) => ({
      PK: i.PK as string,
      SK: i.SK as string,
    }));
  }

  async queryIndex(request: IndexQueryRequest): Promise<Page<Item>> {
    await tick();
    const index = indexDefinition(request.index);
    const tuple = (i: Item): [string, string, string] => [
      String(i[index.sortKey]),
      i.PK as string,
      i.SK as string,
    ];
    const start = request.startKey === undefined ? undefined : tuple(request.startKey);
    const order = request.descending === true ? -1 : 1;
    const cmp = (a: [string, string, string], b: [string, string, string]): number => {
      for (let k = 0; k < 3; k++) {
        if ((a[k] as string) < (b[k] as string)) return -1;
        if ((a[k] as string) > (b[k] as string)) return 1;
      }
      return 0;
    };
    const matches: Item[] = [];
    for (const partition of this.#partitions.values()) {
      for (const item of partition.values()) {
        if (this.#expired(item) || item[index.partitionKey] !== request.pk) continue;
        const sk = item[index.sortKey];
        if (typeof sk !== 'string') continue;
        if (request.skBelow !== undefined && !(sk < request.skBelow)) continue;
        if (request.skAtLeast !== undefined && sk < request.skAtLeast) continue;
        if (start !== undefined && cmp(tuple(item), start) * order <= 0) continue;
        matches.push(item);
      }
    }
    matches.sort((a, b) => cmp(tuple(a), tuple(b)) * order);
    return this.#pageOf(matches, request.limit, (i) => ({
      PK: i.PK as string,
      SK: i.SK as string,
      [index.partitionKey]: i[index.partitionKey] as string,
      [index.sortKey]: i[index.sortKey] as string,
    }));
  }

  async scanPrefix(request: ScanPrefixRequest): Promise<Page<Item>> {
    await tick();
    const all: Item[] = [];
    for (const [pk, partition] of this.#partitions) {
      if (!pk.startsWith(request.pkPrefix)) continue;
      const item = partition.get(request.sk);
      if (item !== undefined && !this.#expired(item)) all.push(item);
    }
    all.sort((a, b) => ((a.PK as string) < (b.PK as string) ? -1 : 1));
    const after = request.startKey?.PK;
    const rest = typeof after === 'string' ? all.filter((i) => (i.PK as string) > after) : all;
    return this.#pageOf(rest, request.limit, (i) => ({ PK: i.PK as string, SK: i.SK as string }));
  }

  #pageOf(matches: Item[], limit: number, lastKeyOf: (item: Item) => Item): Page<Item> {
    const items = matches.slice(0, limit).map((i) => structuredClone(i));
    const last = items.at(-1);
    if (matches.length <= limit || last === undefined) return { items };
    return { items, lastKey: lastKeyOf(last) };
  }

  async batchWrite(items: Item[]): Promise<void> {
    await tick();
    if (items.length > MAX_BATCH_ITEMS)
      throw tooManyItems('batch write', items.length, MAX_BATCH_ITEMS);
    const records: TrackingChangeRecord[] = [];
    for (const item of items) this.#write(keyOf(item), item, records);
    this.#emit(records);
  }

  async transact(ops: TransactOp[]): Promise<void> {
    await tick();
    if (ops.length > MAX_TRANSACT_ITEMS) {
      throw tooManyItems('transaction', ops.length, MAX_TRANSACT_ITEMS);
    }
    const keyFor = (op: TransactOp): ItemKey =>
      'put' in op
        ? keyOf(op.put)
        : 'update' in op
          ? op.update
          : 'delete' in op
            ? op.delete
            : op.check;
    const seen = new Set<string>();
    for (const op of ops) {
      const k = keyFor(op);
      const id = `${k.PK}\u0000${k.SK}`;
      if (seen.has(id)) {
        throw new SpurError('CONFIG_INVALID', 'A transaction touches each item at most once', {
          details: { PK: k.PK, SK: k.SK },
        });
      }
      seen.add(id);
    }
    const records: TrackingChangeRecord[] = [];
    const reasons: CancellationReason[] = ops.map((op) => {
      const condition = op.condition;
      if (condition === undefined) return 'None';
      return evaluateCondition(this.#read(keyFor(op), records), condition)
        ? 'None'
        : 'ConditionalCheckFailed';
    });
    if (reasons.some((r) => r !== 'None')) {
      this.#emit(records);
      throw transactionCanceled(reasons);
    }
    for (const op of ops) {
      const k = keyFor(op);
      if ('put' in op) this.#write(k, op.put, records);
      else if ('update' in op) {
        this.#write(k, applyUpdate(k, this.#read(k, records), op.changes), records);
      } else if ('delete' in op) this.#write(k, undefined, records);
    }
    this.#emit(records);
  }
}

export interface MemoryTrackingStoreOptions extends MemoryItemTableOptions {
  retention?: Partial<Retention>;
}

/** TrackingStore over a MemoryItemTable, for unit tests and `SPUR_RUNTIME=memory`. */
export function createMemoryTrackingStore(options: MemoryTrackingStoreOptions = {}): TrackingStore {
  const clock = options.clock ?? new SystemClock();
  const table = new MemoryItemTable({
    clock,
    ...(options.onChange === undefined ? {} : { onChange: options.onChange }),
  });
  return createTrackingStore({
    table,
    clock,
    ...(options.retention === undefined ? {} : { retention: options.retention }),
  });
}
