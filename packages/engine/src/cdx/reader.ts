import { zstdDecompressSync } from 'node:zlib';
import { SpurError } from '@spur/domain';
import type { ArtifactBlobRef, BlobStore } from '@spur/ports';
import { readAll } from '../read-all.ts';

/**
 * The JSON body of one record, with one ranged GET (REQ-BLOB-005). `ref` is an artifact's `tree`,
 * or its `blob` when that is an output record.
 */
export async function readCdxRecord(
  blobs: Pick<BlobStore, 'get'>,
  ref: ArtifactBlobRef,
): Promise<unknown> {
  const { key, offset, length } = ref;
  if (offset === undefined || length === undefined) {
    throw new SpurError('INTERNAL', 'A chunk object record needs an offset and a length', {
      details: { key },
    });
  }
  const frame = await readAll(await blobs.get(key, { offset, length }));
  try {
    return JSON.parse(zstdDecompressSync(frame).toString('utf8'));
  } catch {
    // Not the cause: a JSON error message quotes the text.
    throw new SpurError('INTERNAL', 'Damaged chunk object record', {
      details: { key, offset, length },
    });
  }
}
