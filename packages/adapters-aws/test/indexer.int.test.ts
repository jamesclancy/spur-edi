import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  type TrackingChangeRecord as MemoryChangeRecord,
  SystemClock,
  silentLogger,
} from '@spur/adapters-local';
import { eventually, makeIndexDoc } from '@spur/ports/contract';
import { createInProcessIndexer, type TrackingChangeRecord } from '@spur/search';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import {
  bootstrapSearchIndex,
  bootstrapTrackingTable,
  createDynamoTrackingStore,
  DynamoItemTable,
  OpenSearchIndex,
  openSearchTransport,
} from '../src/index.ts';

// DynamoDB Local accepts any credentials; these are placeholders, not secrets.
const clientConfig = {
  endpoint: inject('dynamoEndpoint'),
  region: 'local',
  credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
};
const tableName = `spur-indexer-${randomUUID()}`;
const transport = openSearchTransport(inject('opensearchUrl'));

beforeAll(async () => {
  await bootstrapTrackingTable(new DynamoDBClient(clientConfig), tableName);
  await bootstrapSearchIndex(transport, { replicas: 0 });
});

describe('WP-312 AC6 in-process indexer with DynamoDB Local and OpenSearch', () => {
  it('NFR-05 a stage completion is searchable within 5 seconds, for its tenant only', async () => {
    const clock = new SystemClock();
    const search = new OpenSearchIndex({ transport });
    const lags: number[] = [];
    const onChange = createInProcessIndexer({
      search,
      clock,
      logger: silentLogger,
      metrics: { emit: (_name, value) => lags.push(value) },
    });
    const store = createDynamoTrackingStore({ tableName, clientConfig, clock, onChange });
    const tenantId = randomUUID();
    const id = randomUUID();
    await store.createArtifact(tenantId, {
      id,
      kind: 'document',
      direction: 'in',
      stage: 'received',
      runId: randomUUID(),
    });
    const leased = await store.takeLease(tenantId, id, { stage: 'received' }, 60);
    await store.completeStage(tenantId, id, {
      status: 'ok',
      stage: 'parsed',
      expectVersion: leased?.version ?? -1,
    });
    const now = clock.now().getTime();
    const window = {
      from: new Date(now - 3_600_000).toISOString(),
      to: new Date(now + 3_600_000).toISOString(),
    };
    await eventually(async () => {
      const page = await search.query(tenantId, window, {});
      expect(page.items).toMatchObject([{ id, stage: 'parsed', status: 'ok', version: 3 }]);
    }, 5_000);
    expect(lags.length).toBeGreaterThan(0);
    expect((await search.query(randomUUID(), window, {})).items).toEqual([]);
  });

  it('WP-315 AC12 a completed and a retried artifact are indexed, and late images do not win', async () => {
    const clock = new SystemClock();
    const search = new OpenSearchIndex({ transport, refresh: true });
    const indexer = createInProcessIndexer({
      search,
      clock,
      logger: silentLogger,
      metrics: { emit: () => {} },
    });
    const written: TrackingChangeRecord[] = [];
    const onChange = (records: TrackingChangeRecord[]) => {
      written.push(...records);
      return indexer(records);
    };
    const store = createDynamoTrackingStore({ tableName, clientConfig, clock, onChange });
    const tenantId = randomUUID();
    const id = randomUUID();
    const now = clock.now().getTime();
    const window = {
      from: new Date(now - 3_600_000).toISOString(),
      to: new Date(now + 3_600_000).toISOString(),
    };
    const indexed = async () => {
      await indexer.idle();
      return (await search.query(tenantId, window, {})).items;
    };

    await store.createArtifact(tenantId, {
      id,
      kind: 'document',
      direction: 'in',
      stage: 'received',
      runId: randomUUID(),
    });
    const leased = await store.takeLease(tenantId, id, { stage: 'received' }, 60);
    await store.completeStage(tenantId, id, {
      status: 'error',
      expectVersion: leased?.version ?? -1,
      error: { code: 'CHANNEL_UNREACHABLE', message: 'down' },
    });
    expect(await indexed()).toMatchObject([{ id, status: 'error', version: 3 }]);

    await store.transitionStatus(tenantId, id, {
      from: 'error',
      to: 'queued',
      runId: randomUUID(),
    });
    const latest = await indexed();
    expect(latest).toMatchObject([{ id, status: 'queued', version: 4 }]);

    const older = written.filter((r) => r.newImage?.id === id && Number(r.newImage.version) < 4);
    expect(older).toHaveLength(3);
    for (const record of older) {
      await indexer([record]);
      expect(await indexed()).toEqual(latest);
    }
  });

  it('WP-312 AC1 REQ-SRCH-001 OpenSearch keeps version 3 when version 2 arrives later', async () => {
    const search = new OpenSearchIndex({ transport, refresh: true });
    const doc = makeIndexDoc(randomUUID(), { version: 3 });
    await search.upsert([doc]);
    await search.upsert([{ ...doc, version: 2, messageType: 'late' }]);
    const window = { from: '2026-11-01T00:00:00Z', to: '2026-12-01T00:00:00Z' };
    const page = await search.query(doc.tenantId, window, {});
    expect(page.items).toEqual([doc]);
  });
});

describe('WP-312 onChange of DynamoItemTable', () => {
  it('section 4 emits committed writes in the shape of the memory table', async () => {
    const records: MemoryChangeRecord[] = [];
    const table = new DynamoItemTable({
      tableName,
      clientConfig,
      onChange: (r: TrackingChangeRecord[]) => {
        records.push(...r);
      },
    });
    const take = () => records.splice(0);
    const key = { PK: `p-${randomUUID()}`, SK: 's' };
    const other = { ...key, SK: 't' };

    await table.put({ ...key, v: 1 });
    expect(take()).toEqual([{ eventName: 'INSERT', keys: key, newImage: { ...key, v: 1 } }]);
    await table.put({ ...key, v: 2 });
    expect(take()).toEqual([
      {
        eventName: 'MODIFY',
        keys: key,
        oldImage: { ...key, v: 1 },
        newImage: { ...key, v: 2 },
      },
    ]);
    await table.update(key, { add: { v: 1 } });
    expect(take()).toEqual([{ eventName: 'MODIFY', keys: key, newImage: { ...key, v: 3 } }]);
    await expect(table.put({ ...key }, { notExists: 'PK' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(take()).toEqual([]);

    await table.batchWrite([{ ...other, v: 1 }]);
    expect(take()).toEqual([{ eventName: 'INSERT', keys: other, newImage: { ...other, v: 1 } }]);
    await table.transact([
      { put: { ...other, v: 2 } },
      { update: key, changes: { add: { v: 1 } } },
      { check: { ...key, SK: 'none' }, condition: { notExists: 'PK' } },
    ]);
    expect(take()).toEqual([
      { eventName: 'INSERT', keys: other, newImage: { ...other, v: 2 } },
      { eventName: 'MODIFY', keys: key, newImage: { ...key, v: 4 } },
    ]);
    await table.transact([{ delete: other }]);
    expect(take()).toEqual([{ eventName: 'REMOVE', keys: other }]);
    await table.delete(key);
    expect(take()).toEqual([{ eventName: 'REMOVE', keys: key, oldImage: { ...key, v: 4 } }]);
    await table.delete(key);
    expect(take()).toEqual([]);
  });
});
