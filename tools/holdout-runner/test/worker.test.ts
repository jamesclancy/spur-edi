import { randomUUID } from 'node:crypto';
import { createMemoryTrackingStore, MemorySearchIndex, SystemClock } from '@spur/adapters-local';
import type { ArtifactIndexDoc } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { tenantArtifacts } from '../src/local/worker.ts';

describe('artifact reads of the local target (format "expect.artifacts")', () => {
  it('AC5 artifacts come from the tracking store: index hits are read again, and their lineage walked', async () => {
    const clock = new SystemClock();
    const search = new MemorySearchIndex();
    const tracking = createMemoryTrackingStore({ clock });
    const tenant = randomUUID();
    const runId = randomUUID();
    await tracking.createRun(tenant, {
      id: runId,
      trigger: 'event',
      open: true,
      startedAt: clock.now().toISOString(),
    });
    const root = randomUUID();
    const doc = randomUUID();
    const out = randomUUID();
    await tracking.createArtifact(tenant, {
      id: root,
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId,
      filename: 'a.edi',
    });
    await tracking.writeChildren(tenant, root, [
      { id: doc, kind: 'document', direction: 'in', stage: 'parsed', runId },
    ]);
    await tracking.writeChildren(tenant, doc, [
      { id: out, kind: 'document', direction: 'out', stage: 'translated', runId },
    ]);
    // Only the root is indexed, in an older state; the tracking store also holds its children.
    const stored = await tracking.getArtifact(tenant, root);
    if (stored === null) throw new Error('no root');
    const { blob: _b, tree: _t, leaseUntil: _l, ...rootDoc } = stored;
    const indexed: ArtifactIndexDoc = { ...rootDoc, status: 'error' };
    // A stale index entry for an artifact the tracking store does not have is skipped.
    await search.upsert([indexed, { ...indexed, id: randomUUID() }]);

    const found = await tenantArtifacts({ search, tracking, clock }, tenant);
    expect(found.map((a) => [a.id, a.kind, a.direction])).toEqual([
      [root, 'file', 'in'],
      [doc, 'document', 'in'],
      [out, 'document', 'out'],
    ]);
    // The state is the tracking store's, not the index's.
    expect(found[0]?.status).toBe(stored.status);
    expect(stored.status).not.toBe('error');
    expect(await tenantArtifacts({ search, tracking, clock }, randomUUID())).toEqual([]);
  });
});
