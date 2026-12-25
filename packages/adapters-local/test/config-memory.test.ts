// WP-325: the in-memory ConfigSnapshots fake shares one deep-frozen object per version, as the blob
// adapter does since WP-323, and the shared contract's write case catches an adapter that copies
// only part of a snapshot.
import type { CompiledConfig, ConfigSnapshots } from '@spur/ports';
import { expectSnapshotUnchangedByWrites, makeConfig } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { MemoryConfigSnapshots } from '../src/index.ts';

const TENANT = '0190a000-0000-7000-8000-00000000000a';

/** A test adapter whose `current` returns a copy made by `copy` of the stored snapshot. */
function copyingAdapter(copy: (stored: CompiledConfig) => CompiledConfig): ConfigSnapshots {
  const stored = new Map<string, CompiledConfig>();
  return {
    async current(tenantId) {
      const config = stored.get(tenantId);
      if (config === undefined) throw new Error('none');
      return copy(config);
    },
    async publish(tenantId, config) {
      const version = (stored.get(tenantId)?.version ?? 0) + 1;
      stored.set(tenantId, structuredClone({ ...config, version }));
      return version;
    },
  };
}

describe('MemoryConfigSnapshots (WP-325)', () => {
  it('REQ-ARC-006 WP-323 WP-325 AC5 two current calls return the same object', async () => {
    const snapshots = new MemoryConfigSnapshots();
    await snapshots.publish(TENANT, makeConfig(TENANT, 'a1'));
    const first = await snapshots.current(TENANT);
    expect(await snapshots.current(TENANT)).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    await snapshots.publish(TENANT, makeConfig(TENANT, 'a2'));
    const second = await snapshots.current(TENANT);
    expect(second).not.toBe(first);
    expect(second.version).toBe(2);
    expect(first.version).toBe(1);
  });

  it('REQ-ARC-006 WP-323 WP-325 AC5 writing into a nested field of a snapshot throws TypeError', async () => {
    const snapshots = new MemoryConfigSnapshots();
    await snapshots.publish(TENANT, makeConfig(TENANT, 'a1'));
    const read = await snapshots.current(TENANT);
    const [codeList] = read.codeLists;
    expect(codeList).toBeDefined();
    const entry = codeList?.entries.PCE as Record<string, string>;
    expect(() => {
      entry.x12 = 'XX';
    }).toThrow(TypeError);
    expect(() => codeList?.columns.push('edifact')).toThrow(TypeError);
    expect(() => {
      read.checksum = 'x';
    }).toThrow(TypeError);
    expect((await snapshots.current(TENANT)).codeLists[0]?.entries.PCE).toEqual({ x12: 'EA' });
  });

  it('REQ-ARC-006 WP-325 AC5 publish freezes a copy: the object given stays the caller’s', async () => {
    const snapshots = new MemoryConfigSnapshots();
    const config = makeConfig(TENANT, 'a1');
    await snapshots.publish(TENANT, config);
    expect(Object.isFrozen(config)).toBe(false);
    expect(Object.isFrozen(config.codeLists[0])).toBe(false);
    const codeList = config.codeLists[0];
    if (codeList !== undefined) codeList.entries.PCE = { x12: 'changed' };
    expect((await snapshots.current(TENANT)).codeLists[0]?.entries.PCE).toEqual({ x12: 'EA' });
  });
});

describe('the ConfigSnapshots contract write case (WP-325)', () => {
  it('REQ-ARC-003 WP-325 AC6 fails against an adapter that returns a shallow copy', async () => {
    const shallow = copyingAdapter((stored) => ({ ...stored }));
    await expect(expectSnapshotUnchangedByWrites(shallow)).rejects.toThrow();
  });

  it('REQ-ARC-003 WP-325 AC6 fails against an adapter that copies the top-level arrays only', async () => {
    const partial = copyingAdapter((stored) => ({
      ...stored,
      codeLists: stored.codeLists.map((list) => ({ ...list })),
    }));
    await expect(expectSnapshotUnchangedByWrites(partial)).rejects.toThrow();
  });

  it('REQ-ARC-003 WP-325 AC6 passes against an adapter that returns a full copy', async () => {
    await expectSnapshotUnchangedByWrites(copyingAdapter((stored) => structuredClone(stored)));
  });

  it('REQ-ARC-003 WP-325 AC6 passes against the memory adapter', async () => {
    await expectSnapshotUnchangedByWrites(new MemoryConfigSnapshots());
  });
});
