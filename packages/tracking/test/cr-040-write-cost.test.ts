import { describe, expect, it } from 'vitest';
import {
  type Condition,
  conditionFailed,
  createTrackingStore,
  type Item,
  type ItemKey,
  type ItemTable,
  transactionCanceled,
  WriteMeter,
} from '../src/index.ts';

const T = '0190a000-0000-7000-8000-000000000001';
const A = '0190a000-0000-7000-8000-0000000000a1';
const clock = { now: () => new Date('2026-12-24T10:00:00Z') };

/**
 * Just enough of an ItemTable for counters and merge batches. The write meter counts the store's
 * calls on the ItemTable interface, so the counts are those of the memory and DynamoDB tables.
 */
function mapTable(): ItemTable {
  const items = new Map<string, Item>();
  const id = (k: Item | ItemKey) => `${String(k.PK)}\u0000${String(k.SK)}`;
  const holds = (item: Item | undefined, c: Condition | undefined): boolean => {
    if (c === undefined) return true;
    if ('notExists' in c) return item?.[c.notExists] === undefined;
    if ('exists' in c) return item?.[c.exists] !== undefined;
    if ('or' in c) return c.or.some((x) => holds(item, x));
    if ('and' in c) return c.and.every((x) => holds(item, x));
    return c.op === '=' && item?.[c.attr] === c.value;
  };
  const apply = (key: ItemKey, changes: Parameters<ItemTable['update']>[1]): Item => {
    const next: Item = { ...(items.get(id(key)) ?? {}), ...key, ...changes.set };
    for (const [k, v] of Object.entries(changes.add ?? {})) {
      next[k] = BigInt((next[k] as number | bigint | undefined) ?? 0) + BigInt(v);
    }
    return next;
  };
  const table: Partial<ItemTable> = {
    get: async (key) => items.get(id(key)) ?? null,
    query: async ({ pk, skPrefix = '' }) => ({
      items: [...items.values()].filter((i) => i.PK === pk && String(i.SK).startsWith(skPrefix)),
    }),
    put: async (item, condition) => {
      if (!holds(items.get(id(item)), condition)) throw conditionFailed();
      items.set(id(item), item);
    },
    update: async (key, changes, condition) => {
      if (!holds(items.get(id(key)), condition)) throw conditionFailed();
      const next = apply(key, changes);
      items.set(id(key), next);
      return next;
    },
    transact: async (ops) => {
      const reasons = ops.map((op) => {
        const key = 'put' in op ? op.put : 'update' in op ? op.update : null;
        if (key === null) throw new Error('not supported by this fake');
        return holds(items.get(id(key)), op.condition) ? 'None' : 'ConditionalCheckFailed';
      });
      if (reasons.some((r) => r !== 'None')) throw transactionCanceled(reasons);
      for (const op of ops) {
        if ('put' in op) items.set(id(op.put), op.put);
        if ('update' in op) items.set(id(op.update), apply(op.update, op.changes));
      }
    },
  };
  return table as ItemTable;
}

function metered() {
  const meter = new WriteMeter(mapTable());
  return { meter, store: createTrackingStore({ table: meter, clock }) };
}

describe('CR-040 REQ-TRK-002 write cost', () => {
  it('CR-040 REQ-TRK-002 a range allocation is two writes whatever its count', async () => {
    const { meter, store } = metered();
    for (const [callIndex, count] of [1, 2, 100_000].entries()) {
      meter.reset();
      await store.allocateCounterRange(T, 'st02', { artifactId: A, callIndex }, count);
      expect(meter.writes.map((w) => w.op)).toEqual(['update', 'put']);
    }
    // A single allocation costs the same two writes.
    meter.reset();
    await store.allocateCounter(T, 'st02', { artifactId: A, callIndex: 9 });
    expect(meter.writes.map((w) => w.op)).toEqual(['update', 'put']);
    // A repeat takes nothing and writes nothing.
    meter.reset();
    expect(
      await store.allocateCounterRange(T, 'st02', { artifactId: A, callIndex: 2 }, 100_000),
    ).toBe(4n);
    expect(meter.writes).toEqual([]);
  });

  it('CR-040 REQ-TRK-002 addMergeMember stays one transaction of two items with the size', async () => {
    const { meter, store } = metered();
    await store.openMergeBatch(T, 'mk', { batchId: 'b1' });
    for (const [i, size] of [10, 20, 30].entries()) {
      meter.reset();
      await store.addMergeMember(T, {
        mergeKey: 'mk',
        batchId: 'b1',
        artifactId: `0190a000-0000-7000-8000-00000000000${i}`,
        ref: { key: 'chunk.cdx', offset: 0, length: size },
        size,
      });
      // Both items are under 1 KB: a transactional write of two items is 4 units.
      expect(meter.writes).toEqual([{ op: 'transact', units: 4 }]);
    }
    expect(await store.getMergeBatch(T, 'mk', 'b1')).toMatchObject({ memberCount: 3, bytes: 60 });
  });
});
