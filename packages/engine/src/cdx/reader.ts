import { zstdDecompressSync } from 'node:zlib';
import { SpurError } from '@spur/domain';
import type { ArtifactBlobRef, BlobStore } from '@spur/ports';
import { readAll } from '../read-all.ts';
import { type CdxEntry, cdxHeaderLength, readCdxCount, readCdxIndex } from './format.ts';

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

/**
 * The record written right after `ref` in the same object, with its index entry: two ranged GETs
 * of the index, then one of the record. Undefined when `ref` is the object's last record.
 */
export async function readNextCdxRecord(
  blobs: Pick<BlobStore, 'get'>,
  ref: ArtifactBlobRef,
): Promise<{ entry: CdxEntry; body: unknown } | undefined> {
  const { key, offset, length } = ref;
  if (offset === undefined || length === undefined) return undefined;
  const head = await readAll(await blobs.get(key, { offset: 0, length: cdxHeaderLength(0) }));
  const count = readCdxCount(head);
  const index = readCdxIndex(
    await readAll(await blobs.get(key, { offset: 0, length: cdxHeaderLength(count) })),
  );
  const entry = index.find((e) => e.offset === offset + length);
  if (entry === undefined) return undefined;
  return {
    entry,
    body: await readCdxRecord(blobs, { key, offset: entry.offset, length: entry.length }),
  };
}
