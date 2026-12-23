import { MemoryConfigSnapshots } from '@spur/adapters-local';
import { expect, it } from 'vitest';
import { SnapshotIndexes } from '../../src/translate/snapshot.ts';
import { emptyConfig, TENANT } from '../framework/support.ts';

it('REQ-ENG-030 REQ-ARC-006 rules are indexed once per snapshot version, not per job or document', async () => {
  const indexes = new SnapshotIndexes();
  const store = new MemoryConfigSnapshots();
  await store.publish(TENANT, emptyConfig());
  const first = indexes.get(store, await store.current(TENANT));
  expect(indexes.get(store, await store.current(TENANT))).toBe(first);
  await store.publish(TENANT, emptyConfig());
  const second = indexes.get(store, await store.current(TENANT));
  expect(second).not.toBe(first);
  expect(second.version).toBe(2);
});

it('REQ-ENG-030 the index keeps a bounded number of tenants', () => {
  const indexes = new SnapshotIndexes();
  const store = new MemoryConfigSnapshots();
  const config = (n: number) => ({ ...emptyConfig(), tenantId: `tenant-${n}` });
  const first = indexes.get(store, config(0));
  for (let n = 1; n <= 50; n++) indexes.get(store, config(n));
  expect(indexes.get(store, config(0))).not.toBe(first);
});
