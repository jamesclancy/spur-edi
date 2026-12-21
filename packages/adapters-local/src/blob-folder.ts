import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { SpurError } from '@spur/domain';
import type { BlobMeta, BlobRef, BlobStore, Clock } from '@spur/ports';
import {
  assertKey,
  conflict,
  notFound,
  prepare,
  presign,
  readVerified,
  type StoredMeta,
  storedMetaSchema,
} from './blob-common.ts';
import { SystemClock } from './clock.ts';

export interface FolderBlobStoreOptions {
  /** Root folder; defaults to `.data/blobs` in the working directory. */
  root?: string;
  clock?: Clock;
  presignBaseUrl?: string;
}

const isErrno = (error: unknown, code: string): boolean =>
  error instanceof Error && (error as NodeJS.ErrnoException).code === code;

/**
 * BlobStore on a local folder. Bytes live under `objects/<key>` and metadata under
 * `meta/<key>.json`; the metadata file is created exclusively, so a second put fails.
 */
export class FolderBlobStore implements BlobStore {
  readonly root: string;
  readonly #clock: Clock;
  readonly #baseUrl: string;

  constructor(options: FolderBlobStoreOptions = {}) {
    this.root = resolve(options.root ?? '.data/blobs');
    this.#clock = options.clock ?? new SystemClock();
    this.#baseUrl = options.presignBaseUrl ?? 'http://localhost:4000/blobs';
  }

  objectPath(key: string): string {
    assertKey(key);
    return join(this.root, 'objects', ...key.split('/'));
  }

  #metaPath(key: string): string {
    return `${join(this.root, 'meta', ...key.split('/'))}.json`;
  }

  async put(key: string, body: Readable | Uint8Array, meta: BlobMeta): Promise<BlobRef> {
    const objectPath = this.objectPath(key);
    const metaPath = this.#metaPath(key);
    const { bytes, stored, ref } = await prepare(key, body, meta);
    await mkdir(dirname(metaPath), { recursive: true });
    let claim: Awaited<ReturnType<typeof open>>;
    try {
      claim = await open(metaPath, 'wx');
    } catch (error) {
      if (isErrno(error, 'EEXIST')) throw conflict(key);
      throw error;
    }
    try {
      await mkdir(dirname(objectPath), { recursive: true });
      const file = await open(objectPath, 'w');
      try {
        await file.writeFile(bytes);
      } finally {
        await file.close();
      }
      await claim.writeFile(JSON.stringify(stored));
    } catch (error) {
      await claim.close();
      await rm(metaPath, { force: true });
      throw error;
    }
    await claim.close();
    return ref;
  }

  async get(key: string, range?: { offset: number; length: number }): Promise<Readable> {
    const objectPath = this.objectPath(key);
    let metaText: string;
    let bytes: Uint8Array;
    try {
      metaText = await readFile(this.#metaPath(key), 'utf8');
      bytes = new Uint8Array(await readFile(objectPath));
    } catch (error) {
      if (isErrno(error, 'ENOENT')) throw notFound(key);
      throw error;
    }
    if (metaText === '') throw notFound(key); // put still in progress
    return readVerified(key, bytes, parseStoredMeta(key, metaText), range);
  }

  async presignGet(key: string, ttlSeconds: number): Promise<string> {
    return presign(this.#baseUrl, this.#clock, 'get', key, ttlSeconds);
  }

  async presignPut(key: string, ttlSeconds: number): Promise<string> {
    return presign(this.#baseUrl, this.#clock, 'put', key, ttlSeconds);
  }

  async delete(key: string): Promise<void> {
    const objectPath = this.objectPath(key);
    await rm(this.#metaPath(key), { force: true });
    await rm(objectPath, { force: true });
  }
}

/** A corrupt or truncated metadata file is a real fault, reported as a SpurError. */
function parseStoredMeta(key: string, metaText: string): StoredMeta {
  let json: unknown;
  try {
    json = JSON.parse(metaText);
  } catch {
    throw corruptMeta(key, 'not valid JSON');
  }
  const parsed = storedMetaSchema.safeParse(json);
  if (!parsed.success) throw corruptMeta(key, 'does not match the stored metadata schema');
  return parsed.data;
}

function corruptMeta(key: string, reason: string): SpurError {
  return new SpurError('INTERNAL', `Blob metadata file is corrupt: ${reason}`, {
    details: { key },
  });
}
