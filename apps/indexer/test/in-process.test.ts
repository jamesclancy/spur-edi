import { randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemorySearchIndex,
  silentLogger,
  TestClock,
} from '@spur/adapters-local';
import { createInProcessIndexer } from '@spur/search';
import { expect, it } from 'vitest';
import { TENANT_A, WINDOW } from './support.ts';

it('WP-312 AC6 NFR-05 the memory tracking store feeds a stage completion to the memory index', async () => {
  const clock = new TestClock('2026-11-20T00:00:00.000Z');
  const search = new MemorySearchIndex();
  const lags: number[] = [];
  const onChange = createInProcessIndexer({
    search,
    clock,
    logger: silentLogger,
    metrics: { emit: (_name, value) => lags.push(value) },
  });
  const store = createMemoryTrackingStore({ clock, onChange });
  const id = randomUUID();
  const created = await store.createArtifact(TENANT_A, {
    id,
    kind: 'document',
    direction: 'in',
    stage: 'received',
    runId: randomUUID(),
  });
  const leased = await store.takeLease(TENANT_A, id, { stage: created.stage }, 60);
  await store.completeStage(TENANT_A, id, {
    status: 'ok',
    stage: 'parsed',
    expectVersion: leased?.version ?? -1,
  });
  await onChange.idle();
  const page = await search.query(TENANT_A, WINDOW, {});
  expect(page.items).toMatchObject([{ id, stage: 'parsed', status: 'ok', version: 3 }]);
  expect(lags.length).toBeGreaterThan(0);
});
