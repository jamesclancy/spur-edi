import { randomUUID } from 'node:crypto';
import {
  createMemoryTrackingStore,
  MemoryScheduleStore,
  MemorySearchIndex,
  SystemClock,
  TestClock,
} from '@spur/adapters-local';
import { scheduleIdOf, scheduleTarget } from '@spur/engine';
import type { ArtifactFilter, ArtifactIndexDoc, TrackingStore } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { MAX_ADVANCE_SECONDS, OffsetClock } from '../src/clock.ts';
import { removeTenantSchedules, stackStartMs, tenantArtifacts } from '../src/local/worker.ts';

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

/** A file artifact of `tenant`, created now on the store's clock and indexed as it is. */
async function indexedFile(
  tracking: TrackingStore,
  search: MemorySearchIndex,
  tenant: string,
  runId: string,
  filename: string,
): Promise<string> {
  const id = randomUUID();
  await tracking.createArtifact(tenant, {
    id,
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId,
    filename,
  });
  const stored = await tracking.getArtifact(tenant, id);
  if (stored === null) throw new Error('no artifact');
  const { blob: _b, tree: _t, leaseUntil: _l, ...doc } = stored;
  await search.upsert([doc]);
  return id;
}

describe('artifact reads after clock steps (WP-541, HB-6)', () => {
  it('CR-037 sections 12 and 13 Q-287 point 6 AC1 every artifact is found after clock steps of 30, 60 and 90 days', async () => {
    const real = new TestClock('2026-12-25T09:00:00.000Z');
    const clock = new OffsetClock(0, real);
    const index = new MemorySearchIndex();
    const filters: ArtifactFilter[] = [];
    const search = Object.assign(Object.create(index) as MemorySearchIndex, {
      query: (
        tenantId: string,
        filter: ArtifactFilter,
        page: Parameters<MemorySearchIndex['query']>[2],
      ) => {
        filters.push(filter);
        return index.query(tenantId, filter, page);
      },
    });
    const tracking = createMemoryTrackingStore({ clock });
    const tenant = randomUUID();
    const runId = randomUUID();
    await tracking.createRun(tenant, {
      id: runId,
      trigger: 'event',
      open: true,
      startedAt: clock.now().toISOString(),
    });
    const startedAtMs = stackStartMs(clock);
    const ids = [await indexedFile(tracking, index, tenant, runId, 'start.edi')];
    real.advanceSeconds(60);
    clock.advance(MAX_ADVANCE_SECONDS);
    ids.push(await indexedFile(tracking, index, tenant, runId, 'after-30.edi'));
    clock.advance(MAX_ADVANCE_SECONDS);
    real.advanceSeconds(60);
    clock.advance(MAX_ADVANCE_SECONDS);
    ids.push(await indexedFile(tracking, index, tenant, runId, 'after-90.edi'));

    const found = await tenantArtifacts({ search, tracking, clock }, tenant, startedAtMs);
    expect(found.map((a) => a.id).sort()).toEqual([...ids].sort());
    const window = filters.at(-1);
    if (window === undefined) throw new Error('no query');
    const day = 86_400_000;
    expect(Date.parse(window.from)).toBeGreaterThanOrEqual(startedAtMs - day);
    expect(Date.parse(window.from)).toBeLessThanOrEqual(startedAtMs);
    expect(Date.parse(window.to)).toBeGreaterThanOrEqual(clock.now().getTime() + day);
    // Without a remembered start, the clock's time less its advance is the start.
    const again = await tenantArtifacts({ search, tracking, clock }, tenant);
    expect(again.map((a) => a.id).sort()).toEqual([...ids].sort());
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
