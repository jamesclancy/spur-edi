import type { Readable } from 'node:stream';
import type { BlobMeta, BlobRef, BlobStore, Clock, PresignPutMeta } from '@spur/ports';
import {
  assertKey,
  conflict,
  notFound,
  parsePresignPutMeta,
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
  /** Metadata of the last presigned PUT per key (CR-025). */
  readonly #presigned = new Map<string, PresignPutMeta>();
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

  /** Records `meta` against the key (CR-025); a call without meta clears the record. */
  async presignPut(key: string, ttlSeconds: number, meta?: PresignPutMeta): Promise<string> {
    const recorded = parsePresignPutMeta(meta);
    const url = presign(this.#baseUrl, this.#clock, 'put', key, ttlSeconds);
    if (recorded === undefined) this.#presigned.delete(key);
    else this.#presigned.set(key, recorded);
    return url;
  }

  /** Test hook: the metadata the last presigned PUT for `key` carried, if any (CR-025). */
  presignedMeta(key: string): PresignPutMeta | undefined {
    const meta = this.#presigned.get(key);
    return meta === undefined ? undefined : { ...meta };
  }

  async delete(key: string): Promise<void> {
    assertKey(key);
    this.#objects.delete(key);
    this.#presigned.delete(key);
  }

  /** Test hook: flips the first byte of a stored object without updating its metadata. */
  tamper(key: string): void {
    const object = this.#objects.get(key);
    if (object === undefined) throw notFound(key);
    object.bytes[0] = (object.bytes[0] ?? 0) ^ 0xff;
  }
}
