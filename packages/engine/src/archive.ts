import type { BlobMeta, BlobStore } from '@spur/ports';
import { putSame, storeInbound } from './receive/objects.ts';

const yearMonth = (at: Date): string => at.toISOString().slice(0, 7).replaceAll('-', '/');

/** Longest file name in an archive key, in characters: S3 allows 1,024 bytes for the whole key. */
const MAX_ARCHIVE_NAME = 200;

/** Section 7 `archive/`. Characters a key segment cannot hold become `_`. */
export function archiveKey(tenantId: string, channelId: string, at: Date, name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it removes.
  const safe = [...name.replace(/[/\\\u0000-\u001f\u007f]/g, '_')]
    .slice(0, MAX_ARCHIVE_NAME)
    .join('');
  const segment = safe === '.' || safe === '..' ? '_' : safe;
  return `t/${tenantId}/archive/${channelId}/${yearMonth(at)}/${segment}`;
}

/**
 * Copies a file of a channel with `archive` on to the archive (REQ-CH-012): received files in
 * receive, and sent files in deliver before the send (Q-665, Q-667). A name can come back within
 * a month. The same bytes need no second copy; other bytes go beside the first under
 * `<filename>.<artifactId>` (section 7, S3 layout, Q-269 point 3).
 */
export async function archiveCopy(
  blobs: BlobStore,
  key: string,
  bytes: Uint8Array,
  meta: BlobMeta & { sha256: string },
): Promise<void> {
  if (await putSame(blobs, key, bytes, meta)) return;
  await storeInbound(blobs, `${key}.${meta.artifactId}`, bytes, meta);
}
