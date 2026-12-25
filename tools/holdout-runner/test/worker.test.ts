import { randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryScheduleStore,
  MemorySearchIndex,
  SystemClock,
} from '@spur/adapters-local';
import { scheduleIdOf, scheduleTarget } from '@spur/engine';
import type { ArtifactIndexDoc } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { removeTenantSchedules, tenantArtifacts } from '../src/local/worker.ts';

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

describe('a scenario worker on a shared runtime (WP-314b)', () => {
  it("REQ-CH-002 AC1 stopping removes only that tenant's poll schedules, so a finished scenario stops polling", async () => {
    const schedules = new MemoryScheduleStore();
    const [done, next] = [randomUUID(), randomUUID()];
    const [inbound, outbound, other] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [tenant, channel] of [
      [done, inbound],
      [next, other],
    ] as const) {
      await schedules.upsert(
        scheduleIdOf(tenant, channel),
        '* * * * * *',
        'UTC',
        scheduleTarget(tenant, channel),
      );
    }
    const configSnapshots = {
      current: async (tenantId: string) => {
        expect(tenantId).toBe(done);
        return {
          channels: [
            { id: inbound, direction: 'in' as const },
            { id: outbound, direction: 'out' as const },
          ],
        };
      },
    };

    await removeTenantSchedules({ schedules, configSnapshots }, done);

    expect(schedules.list().map((e) => e.id)).toEqual([scheduleIdOf(next, other)]);
  });
});
