import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { zstdCompressSync } from 'node:zlib';
import { SpurError } from '@spur/domain';
import type { CompiledConfig, ConfigPointer, TrackingStore } from '@spur/ports';
import { makeConfig } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/canonical.ts';
import {
  BlobConfigSnapshots,
  decodeSnapshot,
  encodeSnapshot,
  SNAPSHOT_CONTENT_TYPE,
  snapshotArtifactId,
  snapshotKey,
} from '../src/snapshots.ts';
import { memoryPorts, SpyBlobStore } from './helpers.ts';

const A = '0190a000-0000-7000-8000-00000000000a';
const B = '0190a000-0000-7000-8000-00000000000b';

function setup(options: { cacheTenants?: number; maxAttempts?: number } = {}) {
  const ports = memoryPorts();
  const snapshots = new BlobConfigSnapshots({ ...ports, ...options });
  return { ...ports, snapshots };
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function spurCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'none';
  } catch (error) {
    return error instanceof SpurError ? error.code : 'not-a-spur-error';
  }
}

describe('WP-012 snapshot objects', () => {
  it('REQ-BLOB-001 WP-012 AC9 snapshots are written to t/<tenantId>/config/<version>.json.zst', async () => {
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    await snapshots.publish(A, makeConfig(A, 'a2'));
    expect(blobs.puts).toEqual([`t/${A}/config/1.json.zst`, `t/${A}/config/2.json.zst`]);
    const stored = decodeSnapshot(
      new Uint8Array(await readAll(await blobs.inner.get(blobs.puts[1] ?? ''))),
    );
    expect(stored).toEqual({ ...makeConfig(A, 'a2'), version: 2 });
  });

  it('REQ-BLOB-001 WP-012 AC9 a published snapshot object is never overwritten', async () => {
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const before = await readAll(await blobs.inner.get(snapshotKey(A, 1)));
    await snapshots.publish(A, makeConfig(A, 'a2'));
    expect(await readAll(await blobs.inner.get(snapshotKey(A, 1)))).toEqual(before);
    expect(
      await spurCode(
        blobs.put(snapshotKey(A, 1), new Uint8Array([1]), {
          tenantId: A,
          artifactId: snapshotArtifactId(A, 1),
          contentType: SNAPSHOT_CONTENT_TYPE,
        }),
      ),
    ).toBe('CONFLICT');
  });

  it('REQ-BLOB-001 WP-012 AC9 an orphan object left by a crashed publish is skipped, not overwritten', async () => {
    const { snapshots, blobs, tracking } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const orphan = encodeSnapshot({ ...makeConfig(A, 'orphan'), version: 2 });
    await blobs.inner.put(snapshotKey(A, 2), orphan, {
      tenantId: A,
      artifactId: snapshotArtifactId(A, 2),
      contentType: SNAPSHOT_CONTENT_TYPE,
    });
    expect(await snapshots.publish(A, makeConfig(A, 'a3'))).toBe(3);
    expect(await tracking.getConfigPointer(A)).toEqual({ version: 3, blobKey: snapshotKey(A, 3) });
    expect(new Uint8Array(await readAll(await blobs.inner.get(snapshotKey(A, 2))))).toEqual(orphan);
  });

  it('REQ-BLOB-002 WP-012 snapshot objects carry tenant id, a deterministic artifact id and SHA-256', async () => {
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const body = await readAll(await blobs.inner.get(snapshotKey(A, 1)));
    expect(blobs.metas).toEqual([
      {
        tenantId: A,
        artifactId: snapshotArtifactId(A, 1),
        contentType: SNAPSHOT_CONTENT_TYPE,
        sha256: createHash('sha256').update(body).digest('hex'),
      },
    ]);
    expect(snapshotArtifactId(A, 1)).toBe(snapshotArtifactId(A.toUpperCase(), 1));
    expect(snapshotArtifactId(A, 1)).not.toBe(snapshotArtifactId(A, 2));
    expect(snapshotArtifactId(A, 1)).toMatch(/^[0-9a-f-]{8}-[0-9a-f-]{4}-5/);
  });

  it('WP-012 snapshotKey rejects versions below 1', () => {
    expect(() => snapshotKey(A, 0)).toThrow(SpurError);
    expect(() => snapshotKey(A, 1.5)).toThrow(SpurError);
  });

  it('REQ-CON-003 WP-012 publish validates the snapshot with its Zod schema', async () => {
    const { snapshots, blobs } = setup();
    const bad = { ...makeConfig(A, 'a1'), routes: [{ id: 'r' }] } as unknown as CompiledConfig;
    expect(await spurCode(snapshots.publish(A, bad))).toBe('CONFIG_INVALID');
    expect(blobs.puts).toEqual([]);
  });

  it('REQ-ARC-006 WP-012 the stored JSON is canonical: sorted keys, no whitespace', async () => {
    const config = { ...makeConfig(A, 'a1'), version: 1 };
    const bytes = encodeSnapshot(config);
    expect(Buffer.from(bytes)).toEqual(zstdCompressSync(Buffer.from(canonicalJson(config))));
    expect(encodeSnapshot(structuredClone(config))).toEqual(bytes);
  });
});

describe('WP-012 concurrent publish', () => {
  it('REQ-ARC-006 WP-012 AC4 two concurrent publishes produce N+1 and N+2 and the pointer ends at N+2', async () => {
    const { snapshots, blobs, tracking } = setup();
    expect(await snapshots.publish(A, makeConfig(A, 'base'))).toBe(1);
    const versions = await Promise.all([
      snapshots.publish(A, makeConfig(A, 'x')),
      snapshots.publish(A, makeConfig(A, 'y')),
    ]);
    expect([...versions].sort()).toEqual([2, 3]);
    expect(await tracking.getConfigPointer(A)).toEqual({ version: 3, blobKey: snapshotKey(A, 3) });
    for (const v of [2, 3]) {
      const stored = decodeSnapshot(
        new Uint8Array(await readAll(await blobs.inner.get(snapshotKey(A, v)))),
      );
      expect(stored.version).toBe(v);
    }
    expect((await snapshots.current(A)).version).toBe(3);
  });

  it('REQ-ARC-006 WP-012 AC4 many concurrent publishes get distinct consecutive versions', async () => {
    const { snapshots, tracking } = setup({ maxAttempts: 50 });
    const versions = await Promise.all(
      Array.from({ length: 8 }, (_, i) => snapshots.publish(A, makeConfig(A, `c${i}`))),
    );
    expect([...versions].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect((await tracking.getConfigPointer(A))?.version).toBe(8);
  });

  it('REQ-ARC-006 WP-012 AC4 the pointer never moves back when an older publisher finishes last', async () => {
    const ports = memoryPorts();
    // Delays the first pointer write of version 1 until version 2 is in place.
    let releaseFirst: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const tracking: TrackingStore = Object.create(ports.tracking);
    tracking.getConfigPointer = (t) => ports.tracking.getConfigPointer(t);
    tracking.setConfigPointer = async (t, pointer: ConfigPointer, expect) => {
      if (pointer.version === 1) await gate;
      return ports.tracking.setConfigPointer(t, pointer, expect);
    };
    const snapshots = new BlobConfigSnapshots({ blobs: ports.blobs, tracking });
    const first = snapshots.publish(A, makeConfig(A, 'old'));
    await new Promise((r) => setTimeout(r, 10));
    const second = await snapshots.publish(A, makeConfig(A, 'new'));
    releaseFirst();
    expect(await first).toBe(1);
    expect(second).toBe(2);
    expect(await ports.tracking.getConfigPointer(A)).toEqual({
      version: 2,
      blobKey: snapshotKey(A, 2),
    });
  });

  it('WP-012 publish gives up with CONFLICT when no version can be claimed', async () => {
    const ports = memoryPorts();
    const blobs = new SpyBlobStore();
    blobs.put = async () => {
      throw new SpurError('CONFLICT', 'taken');
    };
    const snapshots = new BlobConfigSnapshots({ blobs, tracking: ports.tracking, maxAttempts: 3 });
    expect(await spurCode(snapshots.publish(A, makeConfig(A, 'a')))).toBe('CONFLICT');
  });

  it('WP-012 publish passes through blob store errors other than CONFLICT', async () => {
    const ports = memoryPorts();
    const blobs = new SpyBlobStore();
    blobs.put = async () => {
      throw new SpurError('INTERNAL', 'disk');
    };
    const snapshots = new BlobConfigSnapshots({ blobs, tracking: ports.tracking });
    expect(await spurCode(snapshots.publish(A, makeConfig(A, 'a')))).toBe('INTERNAL');
  });

  it('WP-012 publish gives up with CONFLICT when the pointer keeps changing', async () => {
    const ports = memoryPorts();
    const tracking: TrackingStore = Object.create(ports.tracking);
    tracking.getConfigPointer = async () => null;
    tracking.setConfigPointer = async () => {
      throw new SpurError('CONFLICT', 'moved');
    };
    const snapshots = new BlobConfigSnapshots({ blobs: ports.blobs, tracking, maxAttempts: 2 });
    expect(await spurCode(snapshots.publish(A, makeConfig(A, 'a')))).toBe('CONFLICT');
  });

  it('WP-012 publish passes through pointer errors other than CONFLICT', async () => {
    const ports = memoryPorts();
    const tracking: TrackingStore = Object.create(ports.tracking);
    tracking.getConfigPointer = async () => null;
    tracking.setConfigPointer = async () => {
      throw new SpurError('INTERNAL', 'down');
    };
    const snapshots = new BlobConfigSnapshots({ blobs: ports.blobs, tracking });
    expect(await spurCode(snapshots.publish(A, makeConfig(A, 'a')))).toBe('INTERNAL');
  });
});

describe('WP-012 current and its cache', () => {
  it('REQ-ARC-006 WP-012 AC3 current downloads once per version and serves the cache while the pointer stays', async () => {
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    expect((await snapshots.current(A)).checksum).toBe('a1');
    expect((await snapshots.current(A)).checksum).toBe('a1');
    expect(blobs.gets).toEqual([snapshotKey(A, 1)]);
    await snapshots.publish(A, makeConfig(A, 'a2'));
    expect((await snapshots.current(A)).checksum).toBe('a2');
    expect((await snapshots.current(A)).checksum).toBe('a2');
    expect(blobs.gets).toEqual([snapshotKey(A, 1), snapshotKey(A, 2)]);
  });

  it('REQ-ARC-006 WP-012 overlapping current calls for one version download once', async () => {
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const results = await Promise.all([snapshots.current(A), snapshots.current(A)]);
    expect(results.map((r) => r.checksum)).toEqual(['a1', 'a1']);
    expect(blobs.gets).toHaveLength(1);
  });

  it('REQ-ARC-006 WP-012 loading a new version drops the older version of the tenant', async () => {
    const { snapshots } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    await snapshots.current(A);
    await snapshots.publish(A, makeConfig(A, 'a2'));
    await snapshots.current(A);
    expect(snapshots.cachedVersions()).toEqual([[A, 2]]);
  });

  it('REQ-ARC-006 WP-012 the cache is bounded and evicts the least recently used tenant', async () => {
    const C = '0190a000-0000-7000-8000-00000000000c';
    const { snapshots, blobs } = setup({ cacheTenants: 2 });
    for (const t of [A, B, C]) await snapshots.publish(t, makeConfig(t, t));
    await snapshots.current(A);
    await snapshots.current(B);
    await snapshots.current(A); // A is now the most recently used
    await snapshots.current(C); // evicts B
    expect(snapshots.cachedVersions().map(([t]) => t)).toEqual([A, C]);
    blobs.gets.length = 0;
    await snapshots.current(B);
    expect(blobs.gets).toEqual([snapshotKey(B, 1)]);
  });

  it('REQ-BLOB-002 WP-012 AC8 a tampered snapshot fails verification with SpurError and is not cached', async () => {
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    blobs.inner.tamper(snapshotKey(A, 1));
    expect(await spurCode(snapshots.current(A))).toBe('INTERNAL');
    expect(snapshots.cachedVersions()).toEqual([]);
    expect(await spurCode(snapshots.current(A))).toBe('INTERNAL');
    expect(blobs.gets).toHaveLength(2);
  });

  it('REQ-BLOB-002 WP-012 AC8 bytes that are not a valid snapshot fail with SpurError and are not cached', async () => {
    const { snapshots, blobs, tracking } = setup();
    const key = snapshotKey(A, 1);
    await blobs.inner.put(
      key,
      new Uint8Array(zstdCompressSync(Buffer.from('{"not":"a snapshot"}'))),
      {
        tenantId: A,
        artifactId: snapshotArtifactId(A, 1),
        contentType: SNAPSHOT_CONTENT_TYPE,
      },
    );
    await tracking.setConfigPointer(A, { version: 1, blobKey: key }, null);
    expect(await spurCode(snapshots.current(A))).toBe('INTERNAL');
    expect(snapshots.cachedVersions()).toEqual([]);
  });

  it('REQ-ARC-006 WP-012 a snapshot that does not match its pointer is rejected and not cached', async () => {
    const { snapshots, tracking } = setup();
    await snapshots.publish(B, makeConfig(B, 'b1'));
    await tracking.setConfigPointer(A, { version: 1, blobKey: snapshotKey(B, 1) }, null);
    expect(await spurCode(snapshots.current(A))).toBe('INTERNAL');
    expect(snapshots.cachedVersions()).toEqual([]);
  });

  it('REQ-ARC-006 WP-012 current returns copies, never the cached object itself', async () => {
    const { snapshots } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const first = await snapshots.current(A);
    first.codeLists.length = 0;
    expect((await snapshots.current(A)).codeLists).toHaveLength(1);
  });

  it('WP-012 a cache size below 1 is rejected', () => {
    expect(() => setup({ cacheTenants: 0 })).toThrow(SpurError);
  });
});
