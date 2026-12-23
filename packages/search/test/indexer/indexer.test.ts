import type { Item } from '@spur/tracking';
import { keys } from '@spur/tracking';
import { describe, expect, it } from 'vitest';
import { buildBulkUpsert, indexChanges, type TrackingChangeRecord } from '../../src/index.ts';
import { artifactId, change, harness, rejection, TENANT_A, TENANT_B } from './support.ts';

const ID = artifactId(1);

describe('WP-312 AC1 out-of-order records never regress state', () => {
  it('REQ-SRCH-001 version 3 then version 2 in two batches leaves version 3', async () => {
    const { search, deps } = harness();
    await indexChanges([change({ id: ID, version: 3, status: 'ok' })], deps);
    await indexChanges([change({ id: ID, version: 2, status: 'processing' })], deps);
    expect(search.docs.get(ID)).toMatchObject({ version: 3, status: 'ok' });
  });

  it('REQ-SRCH-001 version 3 then version 2 in one batch sends only version 3', async () => {
    const { search, deps } = harness();
    const result = await indexChanges(
      [change({ id: ID, version: 3 }), change({ id: ID, version: 2 })],
      deps,
    );
    expect(search.calls.map((docs) => docs.map((d) => d.version))).toEqual([[3]]);
    expect(result).toEqual({ indexed: 1, failures: [] });
  });
});

describe('WP-312 AC2 lag metric', () => {
  it('REQ-SRCH-001 emits IndexLagSeconds once per batch with the age of the oldest record', async () => {
    const { metrics, deps } = harness();
    await indexChanges(
      [
        change({ id: ID, version: 2, updatedAt: '2026-11-15T10:01:07.500Z' }),
        change({ id: ID, version: 3, updatedAt: '2026-11-15T10:01:09.000Z' }),
        change({ id: artifactId(2), updatedAt: '2026-11-15T10:01:08.000Z' }),
      ],
      deps,
    );
    expect(metrics).toEqual([{ name: 'IndexLagSeconds', value: 2.5 }]);
  });

  it('REQ-SRCH-001 is never negative, and is not emitted when nothing was upserted', async () => {
    const { metrics, search, deps } = harness();
    await indexChanges([change({ updatedAt: '2026-11-15T10:01:11.000Z' })], deps);
    expect(metrics).toEqual([{ name: 'IndexLagSeconds', value: 0 }]);
    await indexChanges([], deps);
    search.errors.push(new Error('down'));
    await indexChanges([change()], deps);
    expect(metrics).toHaveLength(1);
  });
});

describe('WP-312 AC3 only artifact META items are indexed', () => {
  it('REQ-SRCH-001 ignores links, events, counters, other items and removals', async () => {
    const { search, metrics, deps } = harness();
    const at = '2026-11-15T10:00:00.000Z';
    const others = [
      keys.childLink(TENANT_A, ID, artifactId(2)),
      keys.event(TENANT_A, ID, at, 1),
      keys.counterAllocation(TENANT_A, ID, 'c', 0),
      keys.counter(TENANT_A, 'c'),
      keys.run(TENANT_A, ID),
      keys.configPointer(TENANT_A),
      { PK: 'foreign', SK: 'META' },
    ].map(
      (key): TrackingChangeRecord => ({
        eventName: 'INSERT',
        keys: key,
        newImage: { ...key } as Item,
      }),
    );
    const removed: TrackingChangeRecord = { ...change({ id: ID }), eventName: 'REMOVE' };
    expect(await indexChanges([...others, removed], deps)).toEqual({ indexed: 0, failures: [] });
    expect(search.calls).toEqual([]);
    expect(metrics).toEqual([]);

    await indexChanges([...others, change({ id: ID })], deps);
    expect(search.calls.map((docs) => docs.map((d) => d.id))).toEqual([[ID]]);
    expect(search.docs.get(ID)).not.toHaveProperty('blob');
  });
});

describe('WP-312 AC4 tenant id', () => {
  it('REQ-SRCH-002 every document carries and is routed by the tenant of its key', async () => {
    const { search, deps } = harness();
    await indexChanges(
      [change({ id: ID }), change({ id: artifactId(2), tenantId: TENANT_B })],
      deps,
    );
    const body = buildBulkUpsert(search.calls[0] ?? []);
    expect(body[0]).toMatchObject({ index: { _id: ID, routing: TENANT_A } });
    expect(body[1]).toMatchObject({ tenantId: TENANT_A });
    expect(body[2]).toMatchObject({ index: { _id: artifactId(2), routing: TENANT_B } });
    expect(body[3]).toMatchObject({ tenantId: TENANT_B });
  });

  it('REQ-SRCH-002 an image whose tenant or id differs from its key is a failure', async () => {
    const { search, logs, deps } = harness();
    const forged = { ...change({ id: ID, tenantId: TENANT_B }), keys: keys.artifact(TENANT_A, ID) };
    const result = await indexChanges([forged], deps);
    expect(result.failures.map((f) => f.record)).toEqual([forged]);
    expect(search.calls).toEqual([]);
    expect(logs[0]?.data).toMatchObject({
      failed: 1,
      failures: [{ tenantId: TENANT_A, artifactId: ID, code: 'INTERNAL' }],
    });
  });
});

describe('WP-312 AC5 failures are reported per record', () => {
  it('REQ-SRCH-001 a corrupt item fails alone and the rest is indexed', async () => {
    const { search, deps } = harness();
    const corrupt = change({ id: ID });
    corrupt.newImage = { ...(corrupt.newImage as Item), status: 'nonsense' };
    const { newImage: _gone, ...noImage } = change({ id: artifactId(2) });
    const result = await indexChanges([corrupt, noImage, change({ id: artifactId(3) })], deps);
    expect(result.indexed).toBe(1);
    expect(result.failures.map((f) => f.record)).toEqual([corrupt, noImage]);
    expect([...search.docs.keys()]).toEqual([artifactId(3)]);
  });

  it('REQ-SRCH-001 a document the index rejects fails alone', async () => {
    const { search, metrics, deps } = harness();
    search.errors.push(rejection(artifactId(2)));
    const records = [
      change({ id: ID }),
      change({ id: artifactId(2), updatedAt: '2026-11-15T10:00:00.000Z' }),
    ];
    const result = await indexChanges(records, deps);
    expect(result.indexed).toBe(1);
    expect(result.failures.map((f) => f.record)).toEqual([records[1]]);
    expect(metrics).toEqual([{ name: 'IndexLagSeconds', value: 10 }]);
  });

  it('REQ-SRCH-001 when the whole bulk call fails, every record does; content is not logged', async () => {
    const { search, logs, deps } = harness();
    search.errors.push(new Error('boom PO-1001'));
    const records = [change({ id: ID }), change({ id: artifactId(2) })];
    const result = await indexChanges(records, deps);
    expect(result.indexed).toBe(0);
    expect(result.failures.map((f) => f.record)).toEqual(records);
    expect(logs).toHaveLength(1);
    expect(JSON.stringify(logs)).not.toContain('PO-1001');
  });
});
