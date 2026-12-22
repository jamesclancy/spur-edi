// A small ZIP reader on Node built-ins (zlib), enough for the UNECE directory archives:
// stored or deflated entries, no encryption, no ZIP64.
import { crc32, inflateRawSync } from 'node:zlib';
import { SpurError } from '@spur/domain';

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** Upper bound for one inflated entry; the largest D.96A file is under 1 MB. */
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;

const bad = (name: string, message: string): never => {
  throw new SpurError('PARSE_SYNTAX', `${name}: ${message}`, { details: { file: name } });
};

export function readZip(bytes: Uint8Array, name = 'archive'): ZipEntry[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return bad(name, 'not a ZIP archive (no end of central directory)');
  const count = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const entries: ZipEntry[] = [];
  for (let n = 0; n < count; n++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== CENTRAL) {
      return bad(name, 'broken central directory');
    }
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const crc = view.getUint32(offset + 16, true);
    const compressed = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const local = view.getUint32(offset + 42, true);
    const entryName = Buffer.from(bytes.subarray(offset + 46, offset + 46 + nameLength)).toString(
      'latin1',
    );
    offset += 46 + nameLength + extraLength + commentLength;
    if (entryName.endsWith('/')) continue;
    if ((flags & 1) !== 0) bad(name, `${entryName} is encrypted`);
    if (size > MAX_ENTRY_BYTES) bad(name, `${entryName} is larger than ${MAX_ENTRY_BYTES} bytes`);
    if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL) {
      bad(name, `${entryName} has no local header`);
    }
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const raw = bytes.subarray(start, start + compressed);
    let data: Uint8Array;
    if (method === 0) data = raw;
    else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
    else return bad(name, `${entryName} uses unsupported compression method ${method}`);
    if (data.length !== size || crc32(data) !== crc)
      bad(name, `${entryName} fails its CRC or size check`);
    entries.push({ name: entryName, data: new Uint8Array(data) });
  }
  return entries;
}
