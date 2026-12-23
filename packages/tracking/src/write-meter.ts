import { itemSize } from './codecs/size.ts';
import type {
  Condition,
  IndexQueryRequest,
  Item,
  ItemTable,
  Page,
  QueryRequest,
  ScanPrefixRequest,
  TransactOp,
  Update,
} from './item-table.ts';
import type { ItemKey } from './keys.ts';

/** One metered write call. */
export interface MeteredWrite {
  op: 'put' | 'update' | 'delete' | 'batchWrite' | 'transact';
  units: number;
}

/** Write units for one item of `bytes`: one per started kilobyte, at least one. */
export function writeUnits(bytes: number): number {
  return Math.max(1, Math.ceil(bytes / 1024));
}

/**
 * An ItemTable wrapper that counts DynamoDB write units per call (REQ-TRK-002): a standard write
 * costs one unit per started KB of the item, a transactional write twice that. Updates are sized
 * by the item they return; deletes and failed writes count one unit per item, as DynamoDB still
 * charges for them. Reads pass through uncounted.
 */
export class WriteMeter implements ItemTable {
  readonly #inner: ItemTable;
  readonly writes: MeteredWrite[] = [];

  constructor(inner: ItemTable) {
    this.#inner = inner;
  }

  /** Total write units since construction or the last reset. */
  get units(): number {
    return this.writes.reduce((sum, w) => sum + w.units, 0);
  }

  reset(): void {
    this.writes.length = 0;
  }

  async #meter<T>(op: MeteredWrite['op'], units: number, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } finally {
      this.writes.push({ op, units });
    }
  }

  get(key: ItemKey): Promise<Item | null> {
    return this.#inner.get(key);
  }

  transactGet(keys: ItemKey[]): Promise<(Item | null)[]> {
    return this.#inner.transactGet(keys);
  }

  put(item: Item, condition?: Condition): Promise<void> {
    return this.#meter('put', writeUnits(itemSize(item)), () => this.#inner.put(item, condition));
  }

  async update(key: ItemKey, changes: Update, condition?: Condition): Promise<Item> {
    let units = 1;
    try {
      const item = await this.#inner.update(key, changes, condition);
      units = writeUnits(itemSize(item));
      return item;
    } finally {
      this.writes.push({ op: 'update', units });
    }
  }

  delete(key: ItemKey, condition?: Condition): Promise<void> {
    return this.#meter('delete', 1, () => this.#inner.delete(key, condition));
  }

  query(request: QueryRequest): Promise<Page<Item>> {
    return this.#inner.query(request);
  }

  queryIndex(request: IndexQueryRequest): Promise<Page<Item>> {
    return this.#inner.queryIndex(request);
  }

  scanPrefix(request: ScanPrefixRequest): Promise<Page<Item>> {
    return this.#inner.scanPrefix(request);
  }

  batchWrite(items: Item[]): Promise<void> {
    const units = items.reduce((sum, item) => sum + writeUnits(itemSize(item)), 0);
    return this.#meter('batchWrite', units, () => this.#inner.batchWrite(items));
  }

  transact(ops: TransactOp[]): Promise<void> {
    const units = ops.reduce(
      (sum, op) => sum + 2 * ('put' in op ? writeUnits(itemSize(op.put)) : 1),
      0,
    );
    return this.#meter('transact', units, () => this.#inner.transact(ops));
  }
}
