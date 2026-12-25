import { SpurError } from '@spur/domain';

// The `.cdx` chunk object (REQ-BLOB-004, REQ-BLOB-005). README.md, "Chunk objects", has the layout.

/** `CDX` and the format version. A change of layout takes a new version byte. */
export const CDX_MAGIC = Uint8Array.of(0x43, 0x44, 0x58, 0x01);
export const CDX_CONTENT_TYPE = 'application/vnd.spur.cdx';

/** REQ-BLOB-004, on `tree` records: one per document of the inbound file (Q-265). */
export const MAX_CDX_TREES = 500;
/** REQ-BLOB-004, on the whole object. Decimal megabytes: the stricter reading of 16 MB. */
export const MAX_CDX_BYTES = 16_000_000;

/** `issues` holds the error details of a document that are too large for its item (REQ-TRK-004). */
export const CDX_KINDS = ['tree', 'output', 'issues'] as const;
export type CdxKind = (typeof CDX_KINDS)[number];

export interface CdxEntry {
  readonly kind: CdxKind;
  readonly artifactId: string;
  /** Byte offset of the record's frame from the start of the object. */
  readonly offset: number;
  readonly length: number;
}

const HEAD = CDX_MAGIC.length + 4;
const ENTRY = 1 + 16 + 4 + 4;

/** Bytes of the index header of an object with `records` records. */
export const cdxHeaderLength = (records: number): number => HEAD + records * ENTRY;

export function encodeCdxHeader(entries: readonly CdxEntry[]): Buffer {
  const out = Buffer.alloc(cdxHeaderLength(entries.length));
  out.set(CDX_MAGIC);
  out.writeUInt32BE(entries.length, CDX_MAGIC.length);
  entries.forEach((entry, i) => {
    const at = HEAD + i * ENTRY;
    out.writeUInt8(CDX_KINDS.indexOf(entry.kind), at);
    out.write(entry.artifactId.replaceAll('-', ''), at + 1, 16, 'hex');
    out.writeUInt32BE(entry.offset, at + 17);
    out.writeUInt32BE(entry.length, at + 21);
  });
  return out;
}

/** The number of records of a chunk object, from its first `cdxHeaderLength(0)` bytes. */
export function readCdxCount(bytes: Uint8Array): number {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < HEAD || !CDX_MAGIC.every((b, i) => view[i] === b)) throw damaged();
  return view.readUInt32BE(CDX_MAGIC.length);
}

/** The index of a chunk object, from its bytes or any prefix that holds the whole header. */
export function readCdxIndex(bytes: Uint8Array): CdxEntry[] {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.length < HEAD || !CDX_MAGIC.every((b, i) => view[i] === b)) throw damaged();
  const count = view.readUInt32BE(CDX_MAGIC.length);
  if (view.length < cdxHeaderLength(count)) throw damaged();
  return Array.from({ length: count }, (_, i) => {
    const at = HEAD + i * ENTRY;
    const kind = CDX_KINDS[view.readUInt8(at)];
    if (kind === undefined) throw damaged();
    const hex = view.toString('hex', at + 1, at + 17);
    return {
      kind,
      artifactId: hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
      offset: view.readUInt32BE(at + 17),
      length: view.readUInt32BE(at + 21),
    };
  });
}

const damaged = (): SpurError =>
  new SpurError('INTERNAL', 'Not a chunk object of a known version, or a damaged one');
