import type { Artifact, TrackingStore } from '@spur/ports';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildArtifact,
  type CancellationReason,
  CONFLICT_ATTEMPTS,
  type CountedChild,
  childBatches,
  conditionFailed,
  createdDelta,
  createTrackingStore,
  DEFAULT_RETENTION,
  encodeArtifact,
  type Item,
  type ItemTable,
  itemSize,
  keys,
  MAX_CHILD_BATCH_BYTES,
  movedDelta,
  parseItemKey,
  type TransactOp,
  transactionCanceled,
  writeConflict,
} from '../src/index.ts';

const T = '0190a000-0000-7000-8000-000000000001';
const RUN = '0190a000-0000-7000-8000-0000000000f1';
const NOW = '2026-12-23T00:00:00.000Z';
const id = (n: number): string => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const input = (n: number) =>
  ({ id: id(n), kind: 'file', direction: 'in', stage: 'received', runId: RUN }) as const;

/** An ItemTable whose `transact` and `put` fail as told; every method not stubbed throws. */
function stub(overrides: Partial<ItemTable>): TrackingStore {
  const missing = async (): Promise<never> => {
    throw new Error('not stubbed');
  };
  const table: ItemTable = {
    get: missing,
    transactGet: missing,
    put: missing,
    update: missing,
    delete: missing,
    query: missing,
    queryIndex: missing,
    batchWrite: missing,
    transact: missing,
    scanPrefix: missing,
    ...overrides,
  };
  return createTrackingStore({ table, clock: { now: () => new Date(NOW) } });
}

/** Records each transaction and cancels it with the next queued reasons, if any. */
function transactions(...cancel: CancellationReason[][]) {
  const calls: TransactOp[][] = [];
  const transact = async (ops: TransactOp[]): Promise<void> => {
    calls.push(ops);
    const reasons = cancel.shift();
    if (reasons !== undefined) throw transactionCanceled(reasons);
  };
  return { calls, transact };
}

function countsIn(ops: TransactOp[] | undefined) {
  return (ops ?? []).flatMap((op) => {
    if (!('update' in op)) return [];
    const key = parseItemKey(op.update);
    if (key.type !== 'runCounterShard') throw new Error('unexpected update');
    return [{ runId: key.runId, shard: key.shard, add: op.changes.add }];
  });
}
const putIds = (ops: TransactOp[] | undefined): unknown[] =>
  (ops ?? []).flatMap((op) => ('put' in op ? [op.put.id] : []));

const conflicts = (n: number): CancellationReason[][] =>
  Array.from({ length: n }, () => ['None', 'TransactionConflict']);

const leasedItem = (): Item => {
  const a: Artifact = { ...buildArtifact(T, input(1), NOW), status: 'processing', version: 2 };
  return encodeArtifact(a, DEFAULT_RETENTION);
};

beforeEach(() => {
  // No waiting between attempts; the delay is random() times a growing bound.
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('REQ-TRK-003 the CR-031 "What is counted" table', () => {
  it('REQ-TRK-003 a created artifact counts by its status', () => {
    expect(createdDelta('queued')).toEqual({ pending: 1 });
    expect(createdDelta('processing')).toEqual({ pending: 1 });
    expect(createdDelta('ok')).toEqual({ ok: 1 });
    expect(createdDelta('error')).toEqual({ error: 1 });
    expect(createdDelta('discarded')).toEqual({});
    expect(createdDelta('superseded')).toEqual({});
  });

  it('REQ-TRK-003 a status move counts by both statuses', () => {
    expect(movedDelta('queued', 'processing')).toEqual({});
    expect(movedDelta('processing', 'queued')).toEqual({});
    expect(movedDelta('processing', 'ok')).toEqual({ pending: -1, ok: 1 });
    expect(movedDelta('processing', 'error')).toEqual({ pending: -1, error: 1 });
    // Not in the section 8 table yet (Q-023), so only this test reaches it.
    expect(movedDelta('processing', 'discarded')).toEqual({ pending: -1 });
    expect(movedDelta('queued', 'discarded')).toEqual({ pending: -1 });
    expect(movedDelta('error', 'queued')).toEqual({ pending: 1 });
    expect(movedDelta('error', 'discarded')).toEqual({});
    expect(movedDelta('error', 'superseded')).toEqual({});
    expect(movedDelta('ok', 'superseded')).toEqual({});
  });
});

describe('REQ-TRK-003 child batches fit one transaction', () => {
  const child = (n: number, runId = RUN, pad = 0): CountedChild => ({
    parentId: id(0),
    runId,
    item: { ...keys.artifact(T, id(n)), pad: 'x'.repeat(pad) },
    delta: { pending: 1 },
  });
  const sizes = (batches: CountedChild[][]): number[] => batches.map((b) => b.length);

  it('REQ-TRK-003 99 puts and one count, fewer puts when a batch names more runs', () => {
    expect(childBatches([])).toEqual([]);
    expect(sizes(childBatches(Array.from({ length: 250 }, (_, i) => child(i))))).toEqual([
      99, 99, 52,
    ]);
    const twoRuns = Array.from({ length: 150 }, (_, i) => child(i, i % 2 === 0 ? RUN : id(999)));
    expect(sizes(childBatches(twoRuns))).toEqual([98, 52]);
    const ownRuns = Array.from({ length: 60 }, (_, i) => child(i, id(1000 + i)));
    expect(sizes(childBatches(ownRuns))).toEqual([50, 10]);
    const uncounted = Array.from({ length: 101 }, (_, i) => ({ ...child(i), delta: {} }));
    expect(sizes(childBatches(uncounted))).toEqual([100, 1]);
  });

  it('REQ-TRK-003 99 items near the 100 KB cap split by size, in order', () => {
    const large = Array.from({ length: 99 }, (_, i) => child(i, RUN, 99 * 1024));
    const batches = childBatches(large);
    expect(batches.length).toBeGreaterThan(1);
    expect(batches.flat()).toEqual(large);
    for (const batch of batches) {
      const bytes = batch.reduce((sum, c) => sum + itemSize(c.item), 0);
      expect(bytes).toBeLessThanOrEqual(MAX_CHILD_BATCH_BYTES);
    }
  });
});

describe('REQ-TRK-003 transaction conflicts', () => {
  it('REQ-TRK-003 a conflict on a flip moves the count to the next shard', async () => {
    const { calls, transact } = transactions(...conflicts(2));
    const store = stub({ get: async () => leasedItem(), transact });
    await store.completeStage(T, id(1), { status: 'ok', expectVersion: 2 });
    const counts = calls.flatMap(countsIn);
    const first = counts[0]?.shard as number;
    expect(counts.map((c) => c.shard)).toEqual([0, 1, 2].map((n) => (first + n) % 16));
    for (const c of counts) expect(c.add).toEqual({ pending: -1, ok: 1 });
  });

  it('REQ-TRK-003 a conflict on children moves the count and keeps the children', async () => {
    const { calls, transact } = transactions(...conflicts(1));
    const store = stub({ transact, batchWrite: async () => {} });
    await store.writeChildren(T, id(0), [input(1), input(2)]);
    expect(calls.map(putIds)).toEqual([
      [id(1), id(2)],
      [id(1), id(2)],
    ]);
    const [a, b] = calls.flatMap(countsIn);
    expect(b?.shard).toBe(((a?.shard as number) + 1) % 16);
    expect(b?.add).toEqual({ pending: 2 });
  });

  it('REQ-ENG-004 children that exist are dropped with their count', async () => {
    const { calls, transact } = transactions(
      ['ConditionalCheckFailed', 'None', 'TransactionConflict', 'None'],
      ['ConditionalCheckFailed', 'ConditionalCheckFailed', 'None'],
    );
    const store = stub({ transact, batchWrite: async () => {} });
    await store.writeChildren(T, id(0), [input(1), input(2), input(3)]);
    // The third call would hold no child, so there is none.
    expect(calls.map(putIds)).toEqual([
      [id(1), id(2), id(3)],
      [id(2), id(3)],
    ]);
    expect(calls.flatMap(countsIn).map((c) => c.add)).toEqual([{ pending: 3 }, { pending: 2 }]);
  });

  it('REQ-ENG-003 running out of attempts is INTERNAL, never CONFLICT', async () => {
    const internal = { code: 'INTERNAL' };
    const flip = transactions(...conflicts(20));
    const flipping = stub({ get: async () => leasedItem(), transact: flip.transact });
    await expect(
      flipping.completeStage(T, id(1), { status: 'ok', expectVersion: 2 }),
    ).rejects.toMatchObject(internal);
    expect(flip.calls).toHaveLength(CONFLICT_ATTEMPTS);
    const create = stub({ transact: transactions(...conflicts(20)).transact });
    await expect(create.createArtifact(T, input(1))).rejects.toMatchObject(internal);
    const children = stub({ transact: transactions(...conflicts(20)).transact });
    await expect(children.writeChildren(T, id(0), [input(1)])).rejects.toMatchObject(internal);
  });

  it('REQ-ENG-003 throttling is retried and any other cancellation is INTERNAL', async () => {
    const throttled = transactions(['None', 'ThrottlingError']);
    await stub({ transact: throttled.transact }).createArtifact(T, input(1));
    expect(throttled.calls).toHaveLength(2);
    const invalid = transactions(['ValidationError', 'None']);
    await expect(
      stub({ transact: invalid.transact }).createArtifact(T, input(1)),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(invalid.calls).toHaveLength(1);
  });

  it('REQ-ENG-003 a failed version condition is CONFLICT at once', async () => {
    const { calls, transact } = transactions(['ConditionalCheckFailed', 'TransactionConflict']);
    const store = stub({ get: async () => leasedItem(), transact });
    await expect(
      store.completeStage(T, id(1), { status: 'ok', expectVersion: 2 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(calls).toHaveLength(1);
  });

  it('REQ-ENG-003 a lease that meets a transaction is tried again', async () => {
    const outcomes = [writeConflict(), conditionFailed()];
    const update = vi.fn(async (): Promise<Item> => {
      throw outcomes.shift();
    });
    const lease = stub({ update }).takeLease(T, id(1), { stage: 'received' }, 60);
    expect(await lease).toBeNull();
    expect(update).toHaveBeenCalledTimes(2);
    const busy = stub({ update: async () => Promise.reject(writeConflict()) });
    await expect(busy.takeLease(T, id(1), { stage: 'received' }, 60)).rejects.toMatchObject({
      code: 'INTERNAL',
      details: { attempts: CONFLICT_ATTEMPTS },
    });
  });

  it('REQ-TRK-003 a snapshot that meets a transaction is read again', async () => {
    const shard = (n: number, pending: number): Item => ({
      ...keys.runCounterShard(T, RUN, n),
      pending,
    });
    const transactGet = vi
      .fn<ItemTable['transactGet']>()
      .mockRejectedValueOnce(transactionCanceled(['TransactionConflict']))
      .mockResolvedValue([shard(0, 3), null, shard(2, -1)]);
    const counts = await stub({ transactGet }).getRunCounts(T, RUN, { snapshot: true });
    expect(counts).toEqual({ pending: 2, ok: 0, error: 0 });
    expect(transactGet).toHaveBeenCalledTimes(2);
    expect(transactGet.mock.lastCall?.[0]).toHaveLength(16);
  });
});
