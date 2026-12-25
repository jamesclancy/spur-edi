// WP-306f AC7: a merged file's control numbers cost 2 writes per level (counter and allocation
// item), not 2 per document (REQ-TRK-002, CR-040 "Write cost").
import { MemoryItemTable } from '@spur/adapters-local';
import type { Clock } from '@spur/ports';
import { createTrackingStore, type ItemTable, WriteMeter } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { createQueueHandler, flushStage } from '../../src/index.ts';
import { x12Order } from '../envelope/support.ts';
import { received, type World } from '../framework/support.ts';
import { engine, mergeWorld, processAll, pumpAll, receiveRun } from '../merge/support.ts';

/** A counter item (`T#…#CTR#…`) or a counter allocation item (SK `CTR#…`). */
const isCounterWrite = ({ PK, SK }: { PK?: unknown; SK?: unknown }): boolean =>
  String(PK).includes('#CTR#') || String(SK).startsWith('CTR#');

/**
 * Gives the world a tracking store over a memory table whose counter writes go through their own
 * write meter, before anything is stored.
 */
function meterCounters(world: World): WriteMeter {
  const clock: Clock = world.adapters.clock;
  const inner = new MemoryItemTable({ clock });
  const counters = new WriteMeter(inner);
  const by = (key: { PK?: unknown; SK?: unknown }): ItemTable =>
    isCounterWrite(key) ? counters : inner;
  const table: ItemTable = {
    get: (key) => inner.get(key),
    transactGet: (keys) => inner.transactGet(keys),
    query: (request) => inner.query(request),
    queryIndex: (request) => inner.queryIndex(request),
    scanPrefix: (request) => inner.scanPrefix(request),
    put: (item, condition) => by(item).put(item, condition),
    update: (key, changes, condition) => by(key).update(key, changes, condition),
    delete: (key, condition) => by(key).delete(key, condition),
    batchWrite: (items) => inner.batchWrite(items),
    transact: (ops) => inner.transact(ops),
  };
  const tracking = createTrackingStore({ table, clock });
  Object.assign(world.adapters, { tracking });
  Object.assign(world.deps.adapters, { tracking });
  return counters;
}

describe('REQ-TRK-002 counter writes of a merged file', () => {
  it('CR-040 REQ-TRK-002 AC7 a merged file of 500 X12 documents pays 2 counter writes per level', async () => {
    const outputs = Array.from({ length: 500 }, (_, i) => x12Order(`PO-${i + 1}`));
    const world = await mergeWorld({ kind: 'per-run' }, () => outputs);
    const counters = meterCounters(world);
    const { ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);

    const flushes: unknown[] = [];
    const { handlers, delivered } = engine(world.deps);
    await pumpAll(world, {
      ...handlers,
      flush: async (batch) => {
        flushes.push(...batch.map((m) => m.job));
        return [];
      },
    });
    // Translation and the envelope step of a merged document take no control numbers.
    expect(counters.writes).toEqual([]);

    for (const job of flushes) {
      await createQueueHandler('flush', [flushStage], world.deps)([received(job)]);
    }
    await pumpAll(world, handlers);
    expect(delivered).toHaveLength(1);
    // ISA, GS and ST: a counter update and an allocation put each, instead of 2 per document
    // (1,004 writes before CR-040).
    expect(counters.writes.map((w) => w.op)).toEqual([
      'update',
      'put',
      'update',
      'put',
      'update',
      'put',
    ]);
    expect(counters.units).toBe(6);
  }, 120_000);
});
