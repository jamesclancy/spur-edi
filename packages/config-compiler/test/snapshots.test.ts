import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { zstdCompressSync } from 'node:zlib';
import { SpurError } from '@spur/domain';
import type { CompiledConfig, ConfigPointer, TrackingStore } from '@spur/ports';
import { makeConfig } from '@spur/ports/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { canonicalJson } from '../src/canonical.ts';
import {
  BlobConfigSnapshots,
  decodeSnapshot,
  encodeSnapshot,
  SNAPSHOT_CONTENT_TYPE,
  snapshotArtifactId,
  snapshotKey,
} from '../src/snapshots.ts';
import { memoryPorts, SpyBlobStore, snapshotCopies } from './helpers.ts';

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

describe('WP-712 snapshots published before alert rules (CR-042)', () => {
  it('REQ-ARC-006 WP-712 AC6 a snapshot object without alertRules loads with an empty list', async () => {
    const { alertRules: _, ...older } = { ...makeConfig(A, 'v1'), version: 1 };
    const bytes = new Uint8Array(zstdCompressSync(Buffer.from(canonicalJson(older), 'utf8')));
    expect(decodeSnapshot(bytes).alertRules).toEqual([]);
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'v1'));
    const key = snapshotKey(A, 1);
    // The object as a publish before CR-042 wrote it.
    await blobs.inner.delete(key);
    await blobs.inner.put(key, bytes, {
      tenantId: A,
      artifactId: snapshotArtifactId(A, 1),
      contentType: SNAPSHOT_CONTENT_TYPE,
    });
    expect((await snapshots.current(A)).alertRules).toEqual([]);
  });
});

describe('WP-811 snapshots published before webhooks (CR-092)', () => {
  it('REQ-ARC-006 WP-811 AC6 a snapshot object without webhooks loads with an empty list', () => {
    const { webhooks: _, ...older } = { ...makeConfig(A, 'v1'), version: 1 };
    const bytes = new Uint8Array(zstdCompressSync(Buffer.from(canonicalJson(older), 'utf8')));
    expect(decodeSnapshot(bytes).webhooks).toEqual([]);
  });

  it('REQ-SEC-003 WP-811 AC1 a snapshot webhook with a URL does not load', () => {
    const hook = {
      id: A,
      name: 'x',
      events: ['sent'],
      includeTest: false,
      secretRef: 'webhook/a/b',
    };
    const config = { ...makeConfig(A, 'v1'), version: 1 };
    const encode = (webhooks: unknown[]) =>
      new Uint8Array(zstdCompressSync(Buffer.from(canonicalJson({ ...config, webhooks }))));
    expect(decodeSnapshot(encode([hook])).webhooks).toEqual([hook]);
    expect(() => decodeSnapshot(encode([{ ...hook, url: 'https://x.example' }]))).toThrow(
      SpurError,
    );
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

  it('WP-012 a cache size below 1 is rejected', () => {
    expect(() => setup({ cacheTenants: 0 })).toThrow(SpurError);
  });
});

/** A config of about `bytes` bytes of canonical JSON, spread over code list entries. */
function bigConfig(tenantId: string, bytes: number): CompiledConfig {
  const base = makeConfig(tenantId, 'big');
  const entries: Record<string, Record<string, string>> = {};
  const row = { x12: 'EA'.padEnd(40, 'x'), edifact: 'PCE'.padEnd(40, 'y') };
  const perEntry = canonicalJson({ K0000000: row }).length;
  for (let i = 0; i < Math.ceil((bytes * 1.05) / perEntry); i++) {
    entries[`K${String(i).padStart(7, '0')}`] = { ...row };
  }
  return {
    ...base,
    codeLists: [{ id: 'cl-big', code: 'big', name: 'Big', columns: ['x12', 'edifact'], entries }],
  };
}

describe('WP-323 shared frozen snapshots', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('R-03 REQ-ARC-006 WP-323 AC1 current returns the cached snapshot without a copy', async () => {
    const { snapshots } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const first = await snapshots.current(A);
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const second = await snapshots.current(A);
    const third = await snapshots.current(A);
    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(snapshotCopies(clone)).toBe(0);
  });

  it('R-03 REQ-ARC-006 WP-323 AC1 a fresh load is not copied either', async () => {
    const { snapshots } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const first = await snapshots.current(A);
    expect(await snapshots.current(A)).toBe(first);
    expect(snapshotCopies(clone)).toBe(0);
  });

  it('R-03 WP-323 AC2 the snapshot and its nested objects and arrays are frozen', async () => {
    const { snapshots } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const config = await snapshots.current(A);
    const codeList = config.codeLists[0];
    if (codeList === undefined) throw new Error('fixture has a code list');
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.codeLists)).toBe(true);
    expect(Object.isFrozen(codeList.entries)).toBe(true);
    expect(() => {
      (config as { checksum: string }).checksum = 'changed';
    }).toThrow(TypeError);
    expect(() => {
      (codeList.entries.PCE as Record<string, string>).x12 = 'PC';
    }).toThrow(TypeError);
    expect(() => {
      config.routes.push(config.routes[0] as never);
    }).toThrow(TypeError);
    expect(() => {
      codeList.columns.push('edifact');
    }).toThrow(TypeError);
    expect(() => {
      delete (codeList.entries as Record<string, unknown>).PCE;
    }).toThrow(TypeError);
    expect((await snapshots.current(A)).codeLists[0]?.entries.PCE).toEqual({ x12: 'EA' });
  });

  it('R-03 REQ-ARC-006 WP-323 AC3 a new version replaces the cached object and the old one is unchanged', async () => {
    const { snapshots } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const old = await snapshots.current(A);
    const oldCopy = structuredClone(old);
    await snapshots.publish(A, makeConfig(A, 'a2'));
    const next = await snapshots.current(A);
    expect(next).not.toBe(old);
    expect(next.version).toBe(2);
    expect(next.checksum).toBe('a2');
    expect(Object.isFrozen(next)).toBe(true);
    expect(await snapshots.current(A)).toBe(next);
    expect(old).toEqual(oldCopy);
    expect(old.version).toBe(1);
  });

  it('R-03 REQ-ARC-006 WP-323 AC4 ten overlapping current calls for an uncached version download once', async () => {
    const { snapshots, blobs } = setup();
    await snapshots.publish(A, makeConfig(A, 'a1'));
    const results = await Promise.all(Array.from({ length: 10 }, () => snapshots.current(A)));
    expect(blobs.gets).toEqual([snapshotKey(A, 1)]);
    for (const result of results) expect(result).toBe(results[0]);
  });

  it('R-03 WP-323 AC7 current on a cached 5 MB snapshot takes no copy (micro-benchmark, not timed in CI)', async () => {
    const { snapshots } = setup();
    const config = bigConfig(A, 5 * 1024 * 1024);
    expect(canonicalJson(config).length).toBeGreaterThanOrEqual(5 * 1024 * 1024);
    await snapshots.publish(A, config);
    const cached = await snapshots.current(A);
    const clone = vi.spyOn(globalThis, 'structuredClone');
    const rounds = 20;
    const start = performance.now();
    for (let i = 0; i < rounds; i++) expect(await snapshots.current(A)).toBe(cached);
    const sharedMs = (performance.now() - start) / rounds;
    expect(snapshotCopies(clone)).toBe(0);
    clone.mockRestore();
    // What every call cost before WP-323: one structuredClone of the cached snapshot.
    const copyStart = performance.now();
    structuredClone(cached);
    const copyMs = performance.now() - copyStart;
    if (process.env.SPUR_BENCH === '1') {
      process.stdout.write(
        `WP-323 AC7 5 MB snapshot: copy per call ${copyMs.toFixed(2)} ms, shared ${sharedMs.toFixed(4)} ms\n`,
      );
    }
  }, 60_000);
});
