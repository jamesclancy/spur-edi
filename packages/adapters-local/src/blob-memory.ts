import type { Readable } from 'node:stream';
import type { BlobMeta, BlobRef, BlobStore, Clock } from '@spur/ports';
import {
  assertKey,
  conflict,
  notFound,
  prepare,
  presign,
  readVerified,
  type StoredMeta,
} from './blob-common.ts';
import { SystemClock } from './clock.ts';

export interface MemoryBlobStoreOptions {
  clock?: Clock;
  presignBaseUrl?: string;
}

/** In-process BlobStore for unit tests and `SPUR_RUNTIME=memory`. */
export class MemoryBlobStore implements BlobStore {
  readonly #objects = new Map<string, { bytes: Uint8Array; meta: StoredMeta }>();
  readonly #clock: Clock;
  readonly #baseUrl: string;

  constructor(options: MemoryBlobStoreOptions = {}) {
    this.#clock = options.clock ?? new SystemClock();
    this.#baseUrl = options.presignBaseUrl ?? 'http://localhost:4000/blobs';
  }

  async put(key: string, body: Readable | Uint8Array, meta: BlobMeta): Promise<BlobRef> {
    assertKey(key);
    if (this.#objects.has(key)) throw conflict(key);
    const { bytes, stored, ref } = await prepare(key, body, meta);
    if (this.#objects.has(key)) throw conflict(key);
    this.#objects.set(key, { bytes, meta: stored });
    return ref;
  }

  async get(key: string, range?: { offset: number; length: number }): Promise<Readable> {
    assertKey(key);
    const object = this.#objects.get(key);
    if (object === undefined) throw notFound(key);
    return readVerified(key, object.bytes, object.meta, range);
  }

  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    return presign(this.#baseUrl, this.#clock, 'get', key, ttlSeconds);
  }

  async presignPut(key: string, ttlSeconds: number): Promise<string> {
    return presign(this.#baseUrl, this.#clock, 'put', key, ttlSeconds);
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    this.#objects.delete(key);
  }

  /** Test hook: flips the first byte of a stored object without updating its metadata. */
  tamper(key: string): void {
    const object = this.#objects.get(key);
    if (object === undefined) throw notFound(key);
    object.bytes[0] = (object.bytes[0] ?? 0) ^ 0xff;
  }
}
