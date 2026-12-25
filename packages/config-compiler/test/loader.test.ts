import { SpurError } from '@spur/domain';
import type { TrackingStore } from '@spur/ports';
import { makeConfig } from '@spur/ports/contract';
import { describe, expect, it, vi } from 'vitest';
import { createSnapshotLoader } from '../src/loader.ts';
import { BlobConfigSnapshots, snapshotKey } from '../src/snapshots.ts';
import { memoryPorts, snapshotCopies } from './helpers.ts';

const A = '0190a000-0000-7000-8000-00000000000a';

/** Memory ports with a counter on pointer reads. */
function setup() {
  const ports = memoryPorts();
  let pointerReads = 0;
  const tracking: TrackingStore = Object.create(ports.tracking);
  tracking.getConfigPointer = (t) => {
    pointerReads++;
    return ports.tracking.getConfigPointer(t);
  };
  tracking.setConfigPointer = (t, p, e) => ports.tracking.setConfigPointer(t, p, e);
  const snapshots = new BlobConfigSnapshots({ blobs: ports.blobs, tracking });
  return { ...ports, snapshots, pointerReads: () => pointerReads };
}

describe('WP-012 snapshot loader', () => {
  it('REQ-ARC-006 WP-012 AC3 workers load by version: cached while the pointer stays at N, one download at N+1', async () => {
    const { snapshots, blobs } = setup();
    const loader = createSnapshotLoader(snapshots);
    await snapshots.publish(A, makeConfig(A, 'v1'));
    const first = await loader.load(A);
    expect(first.version).toBe(1);
    for (let i = 0; i < 5; i++) expect((await loader.load(A)).checksum).toBe('v1');
    expect(blobs.gets).toEqual([snapshotKey(A, 1)]);

    await snapshots.publish(A, makeConfig(A, 'v2'));
    for (let i = 0; i < 5; i++) expect((await loader.load(A)).checksum).toBe('v2');
    expect(blobs.gets).toEqual([snapshotKey(A, 1), snapshotKey(A, 2)]);
  });

  it('REQ-ARC-006 WP-012 with the default TTL of 0 every load reads the pointer', async () => {
    const { snapshots, pointerReads } = setup();
    await snapshots.publish(A, makeConfig(A, 'v1'));
    const before = pointerReads();
    const loader = createSnapshotLoader(snapshots);
    await loader.load(A);
    await loader.load(A);
    expect(pointerReads() - before).toBe(2);
  });

  it('REQ-ARC-006 WP-012 with a TTL the pointer is read at most once per TTL per tenant', async () => {
    const { snapshots, clock, pointerReads } = setup();
    await snapshots.publish(A, makeConfig(A, 'v1'));
    const before = pointerReads();
    const loader = createSnapshotLoader(snapshots, { pointerTtlMs: 1000, clock });
    expect((await loader.load(A)).checksum).toBe('v1');
    await snapshots.publish(A, makeConfig(A, 'v2'));
    const afterPublish = pointerReads();
    clock.advance(999);
    expect((await loader.load(A)).checksum).toBe('v1');
    expect(pointerReads()).toBe(afterPublish);
    clock.advance(1);
    expect((await loader.load(A)).checksum).toBe('v2');
    expect(pointerReads() - afterPublish).toBe(1);
    expect(afterPublish - before).toBeGreaterThan(0);
  });

  it('R-03 REQ-CON-006 WP-323 AC5 with a TTL and a fake clock the loader returns the same object within the TTL and reads the pointer after it', async () => {
    const { snapshots, clock, pointerReads } = setup();
    await snapshots.publish(A, makeConfig(A, 'v1'));
    const loader = createSnapshotLoader(snapshots, { pointerTtlMs: 1000, clock });
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const first = await loader.load(A);
    const readsAfterFirst = pointerReads();
    clock.advance(500);
    expect(await loader.load(A)).toBe(first);
    expect(pointerReads()).toBe(readsAfterFirst);
    expect(Object.isFrozen(first)).toBe(true);
    clock.advance(500);
    const again = await loader.load(A);
    expect(pointerReads()).toBe(readsAfterFirst + 1);
    expect(again).toBe(first);
    await snapshots.publish(A, makeConfig(A, 'v2'));
    clock.advance(1000);
    const next = await loader.load(A);
    expect(next).not.toBe(first);
    expect(next.checksum).toBe('v2');
    expect(snapshotCopies(clone)).toBe(0);
    clone.mockRestore();
  });

  it('R-03 REQ-ARC-006 WP-323 the loader with the default TTL returns the shared snapshot', async () => {
    const { snapshots } = setup();
    await snapshots.publish(A, makeConfig(A, 'v1'));
    const loader = createSnapshotLoader(snapshots);
    expect(await loader.load(A)).toBe(await loader.load(A));
    expect(await loader.load(A)).toBe(await snapshots.current(A));
  });

  it('REQ-CON-006 WP-012 a TTL without a clock, or a bad TTL, is rejected', () => {
    const { snapshots, clock } = setup();
    expect(() => createSnapshotLoader(snapshots, { pointerTtlMs: 10 })).toThrow(SpurError);
    expect(() => createSnapshotLoader(snapshots, { pointerTtlMs: -1, clock })).toThrow(SpurError);
    expect(() => createSnapshotLoader(snapshots, { pointerTtlMs: 0.5, clock })).toThrow(SpurError);
  });

  it('REQ-ARC-006 WP-012 a tenant with no snapshot gets NOT_FOUND', async () => {
    const { snapshots } = setup();
    await expect(createSnapshotLoader(snapshots).load(A)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
