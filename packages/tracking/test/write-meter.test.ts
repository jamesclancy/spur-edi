import { describe, expect, it } from 'vitest';
import { conditionFailed, type Item, type ItemTable } from '../src/item-table.ts';
import { WriteMeter, writeUnits } from '../src/write-meter.ts';

function stubTable(): ItemTable & { calls: string[] } {
  const calls: string[] = [];
  const page = { items: [] as Item[] };
  return {
    calls,
    get: async () => {
      calls.push('get');
      return null;
    },
    transactGet: async () => {
      calls.push('transactGet');
      return [];
    },
    put: async (item) => {
      calls.push('put');
      if (item.fail === true) throw conditionFailed();
    },
    update: async (key) => {
      calls.push('update');
      return { ...key, big: 'x'.repeat(1500) };
    },
    delete: async () => void calls.push('delete'),
    query: async () => {
      calls.push('query');
      return page;
    },
    queryIndex: async () => {
      calls.push('queryIndex');
      return page;
    },
    scanPrefix: async () => {
      calls.push('scanPrefix');
      return page;
    },
    batchWrite: async () => void calls.push('batchWrite'),
    transact: async () => void calls.push('transact'),
  };
}

describe('REQ-TRK-002 write meter', () => {
  it('REQ-TRK-002 one unit per started KB, transactions twice, reads free', async () => {
    expect(writeUnits(0)).toBe(1);
    expect(writeUnits(1024)).toBe(1);
    expect(writeUnits(1025)).toBe(2);
    const inner = stubTable();
    const meter = new WriteMeter(inner);
    const key = { PK: 'p', SK: 's' };
    await meter.get(key);
    await meter.transactGet([key]);
    await meter.query({ pk: 'p', limit: 1 });
    await meter.queryIndex({ index: 'GSI1', pk: 'p', limit: 1 });
    await meter.scanPrefix({ pkPrefix: 'p', sk: 'META', limit: 1 });
    expect(meter.units).toBe(0);
    await meter.put({ ...key, a: 'x' });
    await expect(meter.put({ ...key, fail: true })).rejects.toMatchObject({ code: 'CONFLICT' });
    await meter.update(key, { set: { a: 1 } });
    await meter.delete(key);
    await meter.batchWrite([{ ...key }, { ...key, big: 'y'.repeat(2048) }]);
    await meter.transact([{ put: { ...key } }, { check: key, condition: { exists: 'PK' } }]);
    expect(meter.writes).toEqual([
      { op: 'put', units: 1 },
      { op: 'put', units: 1 },
      { op: 'update', units: 2 },
      { op: 'delete', units: 1 },
      { op: 'batchWrite', units: 1 + 3 },
      { op: 'transact', units: 4 },
    ]);
    expect(meter.units).toBe(13);
    meter.reset();
    expect(meter.units).toBe(0);
    expect(inner.calls).toHaveLength(11);
  });
});
