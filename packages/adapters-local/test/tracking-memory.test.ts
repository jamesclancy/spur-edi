import { childId } from '@spur/domain';
import { createTrackingStore, keys, WriteMeter } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import {
  createMemoryTrackingStore,
  evaluateCondition,
  MemoryItemTable,
  TestClock,
  type TrackingChangeRecord,
} from '../src/index.ts';

const T = '0190a000-0000-7000-8000-000000000001';
const P = '0190a000-0000-7000-8000-0000000000a1';
const R = '0190a000-0000-7000-8000-0000000000f1';

describe('REQ-TRK-002 write meter on the happy path', () => {
  it('REQ-TRK-002 lease, write two children, complete stage costs 13 write units', async () => {
    const clock = new TestClock();
    const meter = new WriteMeter(new MemoryItemTable({ clock }));
    const store = createTrackingStore({ table: meter, clock });
    await store.createArtifact(T, {
      id: P,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: R,
    });
    meter.reset();

    const lease = await store.takeLease(T, P, { stage: 'received' }, 300);
    await store.writeChildren(
      T,
      P,
      [0, 1].map((i) => ({
        id: childId(P, 'parsed', i),
        kind: 'document' as const,
        direction: 'in' as const,
        stage: 'parsed' as const,
        runId: R,
      })),
    );
    await store.completeStage(T, P, { status: 'ok', expectVersion: lease?.version ?? 0 });

    // Hand count: every item is under 1 KB, so a standard write is 1 unit and a transactional 2.
    //   lease            1 conditional update of the parent                        = 1
    //   writeChildren    1 transaction (2 children, 1 count) + 1 batch of 2 links  = 6 + 2
    //   completeStage    1 transaction (the parent on its version, 1 count)        = 4
    expect(meter.writes).toEqual([
      { op: 'update', units: 1 },
      { op: 'transact', units: 6 },
      { op: 'batchWrite', units: 2 },
      { op: 'transact', units: 4 },
    ]);
    expect(meter.units).toBe(13);
  });
});

describe('REQ-ARC-003 MemoryItemTable DynamoDB semantics', () => {
  const key = { PK: 'p', SK: 's' };

  it('section 4 onChange receives INSERT, MODIFY and REMOVE records with images', async () => {
    const records: TrackingChangeRecord[] = [];
    const table = new MemoryItemTable({ onChange: (r) => records.push(...r) });
    await table.put({ ...key, v: 1 });
    await table.update(key, { set: { v: 2 }, add: { n: 1 }, remove: ['missing'] });
    await table.delete(key);
    await table.delete(key);
    expect(records.map((r) => r.eventName)).toEqual(['INSERT', 'MODIFY', 'REMOVE']);
    expect(records[1]).toMatchObject({ oldImage: { v: 1 }, newImage: { v: 2, n: 1 } });
    expect(records[2]).toMatchObject({ keys: key, oldImage: { v: 2, n: 1 } });
    await expect(table.put({ ...key }, { exists: 'PK' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(records).toHaveLength(3);
  });

  it('section 7 items past their ttl are invisible with the test clock', async () => {
    const clock = new TestClock('2026-01-01T00:00:00.000Z');
    const records: TrackingChangeRecord[] = [];
    const table = new MemoryItemTable({ clock, onChange: (r) => records.push(...r) });
    const ttl = Date.parse('2026-01-01T00:01:00.000Z') / 1000;
    await table.put({ ...key, ttl });
    await table.put({ PK: 'p', SK: 't', ttl, GSI3PK: 'x', GSI3SK: 'a' });
    await table.put({ PK: 'p2', SK: 'META', ttl });
    expect(table.size).toBe(3);
    clock.advanceSeconds(60);
    expect(table.size).toBe(0);
    expect(await table.get(key)).toBeNull();
    expect((await table.query({ pk: 'p', limit: 10 })).items).toEqual([]);
    expect((await table.queryIndex({ index: 'GSI3', pk: 'x', limit: 10 })).items).toEqual([]);
    expect((await table.scanPrefix({ pkPrefix: 'p', sk: 'META', limit: 10 })).items).toEqual([]);
    await table.put({ ...key, fresh: true }, { notExists: 'PK' });
    expect(records.filter((r) => r.eventName === 'REMOVE')).toHaveLength(1);
  });

  it('REQ-ENG-005 transactions are all or nothing and report per-item reasons', async () => {
    const table = new MemoryItemTable();
    await table.put({ ...key, n: 1n });
    const failing = table.transact([
      { put: { PK: 'a', SK: 'b' } },
      { update: key, changes: { add: { n: 1 } }, condition: { attr: 'n', op: '=', value: 5 } },
      { check: { PK: 'c', SK: 'd' }, condition: { notExists: 'PK' } },
    ]);
    await expect(failing).rejects.toMatchObject({
      code: 'CONFLICT',
      details: { cancellationReasons: ['None', 'ConditionalCheckFailed', 'None'] },
    });
    expect(await table.get({ PK: 'a', SK: 'b' })).toBeNull();
    await table.transact([
      { put: { PK: 'a', SK: 'b' } },
      { update: key, changes: { add: { n: 1 } }, condition: { attr: 'n', op: '>=', value: 1 } },
      { delete: { PK: 'a', SK: 'x' } },
    ]);
    expect(await table.get(key)).toEqual({ ...key, n: 2n });
    await expect(table.transact([{ put: { ...key } }, { delete: key }])).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
    await expect(
      table.transact(Array.from({ length: 101 }, (_, i) => ({ put: { PK: 'x', SK: String(i) } }))),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(
      table.batchWrite(Array.from({ length: 26 }, (_, i) => ({ PK: 'x', SK: String(i) }))),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    await expect(table.put({ PK: '', SK: 'x' })).rejects.toMatchObject({ code: 'INTERNAL' });
    await table.put({ ...key, s: 'text' });
    await expect(table.update(key, { add: { s: 1 } })).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('REQ-TRK-003 transactGet reads live items in key order, at most 100', async () => {
    const clock = new TestClock('2026-01-01T00:00:00.000Z');
    const table = new MemoryItemTable({ clock });
    await table.put({ ...key, n: 1 });
    await table.put({ PK: 'p', SK: 'old', ttl: Date.parse('2026-01-01T00:00:01.000Z') / 1000 });
    clock.advanceSeconds(1);
    const missing = { PK: 'p', SK: 'none' };
    expect(await table.transactGet([missing, key, { PK: 'p', SK: 'old' }])).toEqual([
      null,
      { ...key, n: 1 },
      null,
    ]);
    const many = Array.from({ length: 101 }, (_, i) => ({ PK: 'x', SK: String(i) }));
    await expect(table.transactGet(many)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('section 7 queries page in key order and scans filter by prefix', async () => {
    const table = new MemoryItemTable();
    for (const sk of ['C#3', 'C#1', 'E#1', 'C#2']) await table.put({ PK: 'p', SK: sk });
    const first = await table.query({ pk: 'p', skPrefix: 'C#', limit: 2 });
    expect(first.items.map((i) => i.SK)).toEqual(['C#1', 'C#2']);
    const second = await table.query({
      pk: 'p',
      skPrefix: 'C#',
      limit: 2,
      ...(first.lastKey ? { startKey: first.lastKey } : {}),
    });
    expect(second.items.map((i) => i.SK)).toEqual(['C#3']);
    expect(second.lastKey).toBeUndefined();
    for (const pk of ['T#x#CTR#b', 'T#x#CTR#a', 'T#y#CTR#a'])
      await table.put({ PK: pk, SK: 'META' });
    const scan1 = await table.scanPrefix({ pkPrefix: 'T#x#CTR#', sk: 'META', limit: 1 });
    expect(scan1.items.map((i) => i.PK)).toEqual(['T#x#CTR#a']);
    const scan2 = await table.scanPrefix({
      pkPrefix: 'T#x#CTR#',
      sk: 'META',
      limit: 1,
      ...(scan1.lastKey ? { startKey: scan1.lastKey } : {}),
    });
    expect(scan2.items.map((i) => i.PK)).toEqual(['T#x#CTR#b']);
    for (const [sk, at] of [
      ['1', 'b'],
      ['2', 'a'],
      ['3', 'a'],
    ] as const) {
      await table.put({ PK: 'q', SK: sk, GSI1PK: 'g', GSI1SK: at });
    }
    await table.put({ PK: 'q', SK: '4', GSI1PK: 'g', GSI1SK: 7 });
    const idx1 = await table.queryIndex({ index: 'GSI1', pk: 'g', limit: 2 });
    expect(idx1.items.map((i) => i.SK)).toEqual(['2', '3']);
    const idx2 = await table.queryIndex({
      index: 'GSI1',
      pk: 'g',
      limit: 2,
      ...(idx1.lastKey ? { startKey: idx1.lastKey } : {}),
    });
    expect(idx2.items.map((i) => i.SK)).toEqual(['1']);
    const below = await table.queryIndex({ index: 'GSI1', pk: 'g', skBelow: 'b', limit: 10 });
    expect(below.items.map((i) => i.SK)).toEqual(['2', '3']);
  });

  it('section 7 conditions compare like DynamoDB', () => {
    const item = { PK: 'p', SK: 's', n: 5, b: 7n, s: 'm', t: true };
    expect(evaluateCondition(item, { attr: 'n', op: '<', value: 6 })).toBe(true);
    expect(evaluateCondition(item, { attr: 'n', op: '<=', value: 5n })).toBe(true);
    expect(evaluateCondition(item, { attr: 'b', op: '>', value: 6 })).toBe(true);
    expect(evaluateCondition(item, { attr: 'b', op: '>=', value: 8n })).toBe(false);
    expect(evaluateCondition(item, { attr: 'n', op: '>', value: 4.5 })).toBe(true);
    expect(evaluateCondition(item, { attr: 's', op: '<>', value: 'n' })).toBe(true);
    expect(evaluateCondition(item, { attr: 's', op: '=', value: 5 })).toBe(false);
    expect(evaluateCondition(item, { attr: 's', op: '<>', value: 5 })).toBe(true);
    expect(evaluateCondition(item, { attr: 't', op: '=', value: true })).toBe(true);
    expect(evaluateCondition(item, { attr: 't', op: '=', value: false })).toBe(false);
    expect(evaluateCondition(undefined, { notExists: 'PK' })).toBe(true);
    expect(
      evaluateCondition(item, {
        and: [{ exists: 'PK' }, { or: [{ exists: 'zz' }, { exists: 'n' }] }],
      }),
    ).toBe(true);
  });

  it('REQ-ARC-002 createMemoryTrackingStore forwards onChange and retention', async () => {
    const records: TrackingChangeRecord[] = [];
    const clock = new TestClock();
    const store = createMemoryTrackingStore({
      clock,
      onChange: (r) => records.push(...r),
      retention: { metadataDays: 1 },
    });
    await store.createArtifact(T, {
      id: P,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: R,
    });
    // One transaction: the artifact and its count.
    expect(records).toHaveLength(2);
    expect(records[0]?.keys).toEqual(keys.artifact(T, P));
    clock.advanceSeconds(86_400);
    expect(await store.getArtifact(T, P)).toBeNull();
    expect(createMemoryTrackingStore()).toBeTypeOf('object');
  });
});
