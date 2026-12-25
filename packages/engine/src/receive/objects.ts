import { createHash } from 'node:crypto';
import { isSpurError, SpurError } from '@spur/domain';
import type { BlobMeta, BlobStore } from '@spur/ports';
import { readAll } from '../read-all.ts';

export const sha256Hex = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

const datePath = (at: Date, length: 'yyyy-mm' | 'yyyy-mm-dd'): string =>
  at.toISOString().slice(0, length.length).replaceAll('-', '/');

/** Section 7 `in/`. */
export const inboundKey = (tenantId: string, at: Date, artifactId: string): string =>
  `t/${tenantId}/in/${datePath(at, 'yyyy-mm-dd')}/${artifactId}`;

type HashedMeta = BlobMeta & { sha256: string };

/** Writes an object once. False when the key already holds other bytes (REQ-BLOB-001). */
export async function putSame(
  blobs: BlobStore,
  key: string,
  bytes: Uint8Array,
  meta: HashedMeta,
): Promise<boolean> {
  try {
    await blobs.put(key, bytes, meta);
    return true;
  } catch (error) {
    if (!isSpurError(error) || error.code !== 'CONFLICT') throw error;
    return sha256Hex(await readAll(await blobs.get(key))) === meta.sha256;
  }
}

/** Stores the received bytes; an object an earlier run of this receive left is kept. */
export async function storeInbound(
  blobs: BlobStore,
  key: string,
  bytes: Uint8Array,
  meta: HashedMeta,
): Promise<void> {
  if (await putSame(blobs, key, bytes, meta)) return;
  throw new SpurError('CONFLICT', 'The artifact id already has an object with other bytes', {
    details: { artifactId: meta.artifactId },
  });
}
