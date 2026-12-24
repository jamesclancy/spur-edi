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

/** Longest file name in an archive key, in characters: S3 allows 1,024 bytes for the whole key. */
const MAX_ARCHIVE_NAME = 200;

/** Section 7 `archive/`. Characters a key segment cannot hold become `_`. */
export function archiveKey(tenantId: string, channelId: string, at: Date, name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
  const safe = [...name.replace(/[/\\\u0000-\u001f\u007f]/g, '_')]
    .slice(0, MAX_ARCHIVE_NAME)
    .join('');
  const segment = safe === '.' || safe === '..' ? '_' : safe;
  return `t/${tenantId}/archive/${channelId}/${datePath(at, 'yyyy-mm')}/${segment}`;
}

type HashedMeta = BlobMeta & { sha256: string };

/** Writes an object once. False when the key already holds other bytes (REQ-BLOB-001). */
async function putSame(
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

/**
 * Copies a file to the archive (REQ-CH-012). A partner can reuse a name within a month. The same
 * bytes need no second copy; other bytes go beside the first under `<filename>.<artifactId>`
 * (section 7, S3 layout).
 */
export async function archiveCopy(
  blobs: BlobStore,
  key: string,
  bytes: Uint8Array,
  meta: HashedMeta,
): Promise<void> {
  if (await putSame(blobs, key, bytes, meta)) return;
  await storeInbound(blobs, `${key}.${meta.artifactId}`, bytes, meta);
}
