// Type-only import: `Readable` is the stream type section 4 names. No stream is created here.
import type { Readable } from 'node:stream';

/** Object metadata (REQ-BLOB-002). */
export interface BlobMeta {
  tenantId: string;
  artifactId: string;
  contentType: string;
  /**
   * Lower-case hex SHA-256 of the body. Optional on `put`: the store computes it, and when the
   * caller passes one, `put` fails if the body does not match.
   */
  sha256?: string;
}

/** Where an object, or a byte range of it, lives (REQ-BLOB-004). */
export interface BlobRef {
  key: string;
  size: number;
  sha256: string;
  offset?: number;
  length?: number;
}

export interface BlobRange {
  offset: number;
  length: number;
}

export interface BlobStore {
  /** Write-once: a second put to the same key fails with SpurError CONFLICT (REQ-BLOB-001). */
  put(key: string, body: Readable | Uint8Array, meta: BlobMeta): Promise<BlobRef>;
  /** Verifies the stored SHA-256 before returning bytes (REQ-BLOB-002). Missing key: NOT_FOUND. */
  get(key: string, range?: { offset: number; length: number }): Promise<Readable>;
  presignGet(key: string, ttlSeconds: number): Promise<string>;
  presignPut(key: string, ttlSeconds: number): Promise<string>;
  delete(key: string): Promise<void>;
}
