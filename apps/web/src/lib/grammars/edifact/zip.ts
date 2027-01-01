// A zip reader that checks before it decompresses (WP-917, REQ-CON-003). It reads the end of
// central directory record and the central directory itself, so the entry count and every
// entry's declared sizes go through the limits before any byte is inflated; `fflate` inflates
// one entry at a time, in small chunks, into a buffer of the declared size, and an entry that
// would outgrow it is refused. Offsets are taken relative to where the central directory really
// sits, so a zip with bytes in front (a self-extracting `.EXE`) is read the same way. Nothing in
// an archive is ever run or evaluated: its bytes are only data.
import { SpurError } from '@spur/domain';
import { Inflate } from 'fflate';
import { type Budget, refuse } from './limits';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_SIZE = 22;
const MAX_COMMENT = 0xffff;
/** Compressed bytes pushed to the inflater at a time: at most about 16 MiB of output each. */
const INFLATE_CHUNK = 16 * 1024;

export interface ZipEntry {
  /** The entry name as stored, decoded. */
  name: string;
  method: number;
  size: number;
  compressedSize: number;
  /** Where the local file header starts in the buffer, already corrected for leading bytes. */
  localOffset: number;
  encrypted: boolean;
}

export interface ZipDirectory {
  entries: ZipEntry[];
  /** Bytes in front of the zip data: a self-extractor's program, or 0. */
  leading: number;
}

const u16 = (b: Uint8Array, at: number): number => (b[at] as number) | ((b[at + 1] as number) << 8);
const u32 = (b: Uint8Array, at: number): number =>
  ((b[at] as number) |
    ((b[at + 1] as number) << 8) |
    ((b[at + 2] as number) << 16) |
    ((b[at + 3] as number) << 24)) >>>
  0;

/** Finds the end of central directory record, searching back over a possible comment. */
function findEocd(bytes: Uint8Array): number {
  const last = bytes.length - EOCD_SIZE;
  const first = Math.max(0, last - MAX_COMMENT);
  for (let at = last; at >= first; at--) {
    if (u32(bytes, at) === EOCD_SIGNATURE && at + EOCD_SIZE + u16(bytes, at + 20) <= bytes.length)
      return at;
  }
  return -1;
}

const latin1 = new TextDecoder('latin1');
const utf8 = new TextDecoder('utf-8');

/**
 * Reads the central directory, or returns null when the bytes hold no zip data (no end of
 * central directory record, or no local file header where the first entry should start).
 * Counts the declared entries against the budget before parsing them.
 */
export function readZipDirectory(
  bytes: Uint8Array,
  file: string,
  budget: Budget,
): ZipDirectory | null {
  const eocd = findEocd(bytes);
  if (eocd < 0) return null;
  const count = u16(bytes, eocd + 10);
  const cdSize = u32(bytes, eocd + 12);
  const cdOffset = u32(bytes, eocd + 16);
  if (u16(bytes, eocd + 4) !== 0 || u16(bytes, eocd + 6) !== 0) {
    refuse('unsupported', `${file} is a multi-part zip`, file);
  }
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    refuse('unsupported', `${file} is a zip64 archive, which no directory download uses`, file);
  }
  const cdStart = eocd - cdSize;
  const leading = cdStart - cdOffset;
  if (cdStart < 0 || leading < 0) return null;
  budget.entries(count, file);
  const entries: ZipEntry[] = [];
  let at = cdStart;
  for (let i = 0; i < count; i++) {
    if (at + 46 > eocd || u32(bytes, at) !== CENTRAL_SIGNATURE) {
      refuse('corrupt', `${file} has a damaged central directory`, file);
    }
    const flags = u16(bytes, at + 8);
    const nameLength = u16(bytes, at + 28);
    const next = at + 46 + nameLength + u16(bytes, at + 30) + u16(bytes, at + 32);
    if (next > eocd) refuse('corrupt', `${file} has a damaged central directory`, file);
    const raw = bytes.subarray(at + 46, at + 46 + nameLength);
    entries.push({
      name: (flags & 0x800 ? utf8 : latin1).decode(raw),
      method: u16(bytes, at + 10),
      compressedSize: u32(bytes, at + 20),
      size: u32(bytes, at + 24),
      localOffset: u32(bytes, at + 42) + leading,
      encrypted: (flags & 1) === 1,
    });
    at = next;
  }
  const first = entries[0];
  if (first !== undefined && !hasLocalHeader(bytes, first.localOffset)) return null;
  return { entries, leading };
}

const hasLocalHeader = (bytes: Uint8Array, at: number): boolean =>
  at + 30 <= bytes.length && u32(bytes, at) === LOCAL_SIGNATURE;

/**
 * Decompresses one entry, whose declared sizes the caller has put through the budget. The
 * output never grows past the declared size, and an entry whose data does not match it is
 * refused.
 */
export function extractEntry(bytes: Uint8Array, entry: ZipEntry, label: string): Uint8Array {
  if (entry.encrypted) refuse('unsupported', `${label} is encrypted`, label);
  if (entry.method !== 0 && entry.method !== 8) {
    refuse('unsupported', `${label} uses a compression method other than deflate`, label);
  }
  if (!hasLocalHeader(bytes, entry.localOffset)) {
    refuse('corrupt', `${label} has no local file header`, label);
  }
  const start =
    entry.localOffset +
    30 +
    u16(bytes, entry.localOffset + 26) +
    u16(bytes, entry.localOffset + 28);
  const end = start + entry.compressedSize;
  if (end > bytes.length) refuse('corrupt', `${label} is cut short`, label);
  const data = bytes.subarray(start, end);
  if (entry.method === 0) {
    if (entry.compressedSize !== entry.size) refuse('corrupt', `${label} has wrong sizes`, label);
    return data.slice();
  }
  return inflateBounded(data, entry.size, label);
}

function inflateBounded(data: Uint8Array, size: number, label: string): Uint8Array {
  const out = new Uint8Array(size);
  let written = 0;
  let done = false;
  const inflater = new Inflate((chunk, final) => {
    if (written + chunk.length > size) {
      refuse('corrupt', `${label} holds more than its declared ${size} bytes`, label);
    }
    out.set(chunk, written);
    written += chunk.length;
    if (final) done = true;
  });
  try {
    for (let at = 0; at < data.length && !done; at += INFLATE_CHUNK) {
      const end = Math.min(at + INFLATE_CHUNK, data.length);
      inflater.push(data.subarray(at, end), end === data.length);
    }
  } catch (error) {
    if (error instanceof SpurError) throw error;
    refuse('corrupt', `${label} is not valid deflate data`, label);
  }
  if (written !== size) refuse('corrupt', `${label} holds fewer bytes than it declares`, label);
  return out;
}
