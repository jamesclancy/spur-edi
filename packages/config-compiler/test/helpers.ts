import type { Readable } from 'node:stream';
import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import type { BlobMeta, BlobRef, BlobStore, TrackingStore } from '@spur/ports';
import type { MockInstance } from 'vitest';

/** A memory blob store that counts calls per method and key. */
export class SpyBlobStore implements BlobStore {
  readonly inner = new MemoryBlobStore({ clock: new TestClock() });
  readonly gets: string[] = [];
  readonly puts: string[] = [];
  readonly metas: BlobMeta[] = [];

  async put(key: string, body: Readable | Uint8Array, meta: BlobMeta): Promise<BlobRef> {
    this.puts.push(key);
    this.metas.push(meta);
    return this.inner.put(key, body, meta);
  }

  async get(key: string, range?: { offset: number; length: number }): Promise<Readable> {
    this.gets.push(key);
    return this.inner.get(key, range);
  }

  presignGet(key: string, ttlSeconds: number): Promise<string> {
    return this.inner.presignGet(key, ttlSeconds);
  }

  presignPut(key: string, ttlSeconds: number): Promise<string> {
    return this.inner.presignPut(key, ttlSeconds);
  }

  delete(key: string): Promise<void> {
    return this.inner.delete(key);
  }
}

export function memoryPorts(): { blobs: SpyBlobStore; tracking: TrackingStore; clock: TestClock } {
  const clock = new TestClock('2026-12-21T12:00:00.000Z');
  return { blobs: new SpyBlobStore(), tracking: createMemoryTrackingStore({ clock }), clock };
}

/**
 * Calls of a `structuredClone` spy that copied a compiled config. The memory tracking store
 * clones the small pointer record on read; that is not a snapshot copy.
 */
export function snapshotCopies(clone: MockInstance<typeof structuredClone>): number {
  return clone.mock.calls.filter(([value]) => {
    return typeof value === 'object' && value !== null && 'codeLists' in value;
  }).length;
}
