import { randomBytes, randomUUID } from 'node:crypto';
import { zstdDecompressSync } from 'node:zlib';
import { MemoryBlobStore } from '@spur/adapters-local';
import type { BlobStore } from '@spur/ports';
import { describe, expect, it, vi } from 'vitest';
import { CdxWriter, MAX_CDX_BYTES, readCdxIndex, readCdxRecord } from '../../src/index.ts';
import { TENANT } from '../framework/support.ts';

const [A, B] = [randomUUID(), randomUUID()];

function twoRecords() {
  const cdx = new CdxWriter();
  cdx.append('tree', A, { rec: 'Ä' });
  cdx.append('output', B, [1, 2]);
  return cdx.finish();
}

describe('chunk objects', () => {
  it('REQ-BLOB-005 AC4 the object starts with an index of record offsets and each record decompresses alone', () => {
    const { bytes, records } = twoRecords();
    const index = readCdxIndex(bytes);
    expect(index).toEqual(records);
    expect(index.map((r) => [r.kind, r.artifactId])).toEqual([
      ['tree', A],
      ['output', B],
    ]);
    const bodies = index.map(({ offset, length }) =>
      JSON.parse(zstdDecompressSync(bytes.subarray(offset, offset + length)).toString('utf8')),
    );
    expect(bodies).toEqual([{ rec: 'Ä' }, [1, 2]]);
    expect(index.at(-1)).toMatchObject({ length: bytes.length - (index[1]?.offset ?? 0) });
  });

  it('REQ-BLOB-005 AC3 a record is read with one ranged GET', async () => {
    const { bytes, records } = twoRecords();
    const blobs: BlobStore = new MemoryBlobStore();
    const key = `t/${TENANT}/proc/x`;
    await blobs.put(key, bytes, { tenantId: TENANT, artifactId: A, contentType: 'x/y' });
    const get = vi.spyOn(blobs, 'get');
    const { offset = 0, length = 0 } = records[1] ?? {};
    expect(await readCdxRecord(blobs, { key, offset, length })).toEqual([1, 2]);
    expect(get.mock.calls).toEqual([[key, { offset, length }]]);
    await expect(readCdxRecord(blobs, { key })).rejects.toMatchObject({ code: 'INTERNAL' });
    await expect(readCdxRecord(blobs, { key, offset: 0, length })).rejects.toMatchObject({
      code: 'INTERNAL',
    });
  });

  it('REQ-BLOB-004 Q-265 AC6b the writer holds 500 trees and 500 outputs and refuses a 501st tree', () => {
    const cdx = new CdxWriter();
    for (let i = 0; i < 500; i++) {
      cdx.append('tree', A, i);
      cdx.append('output', B, i);
    }
    expect(() => cdx.append('tree', A, 500)).toThrow(
      expect.objectContaining({ code: 'FILE_TOO_LARGE' }),
    );
    expect(readCdxIndex(cdx.finish().bytes)).toHaveLength(1000);
  });

  it('REQ-BLOB-004 AC4 AC6b the writer refuses a body that would pass 16 MB and stays usable', () => {
    const cdx = new CdxWriter();
    // Random hex compresses to about half.
    const large = randomBytes(9_000_000).toString('hex');
    cdx.append('tree', A, large);
    expect(() => cdx.append('output', B, large)).toThrow(
      expect.objectContaining({ code: 'FILE_TOO_LARGE' }),
    );
    cdx.append('tree', B, 'small');
    const { bytes, records } = cdx.finish();
    expect(bytes.length).toBeLessThanOrEqual(MAX_CDX_BYTES);
    expect(records).toHaveLength(2);
  });

  it('REQ-BLOB-005 a damaged index or a bad artifact id is refused', () => {
    const { bytes } = twoRecords();
    const badKind = Buffer.from(bytes);
    badKind[8] = 9;
    for (const bad of [
      Buffer.from('CDX'),
      Buffer.from('nothing at all'),
      bytes.subarray(0, 20),
      badKind,
    ]) {
      expect(() => readCdxIndex(bad)).toThrow(expect.objectContaining({ code: 'INTERNAL' }));
    }
    expect(() => new CdxWriter().append('tree', 'x', 1)).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
  });
});
