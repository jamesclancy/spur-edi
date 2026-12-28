// Hostile workbook packages for the xlsx codec tests (WP-705 review, S1 to S5): a minimal zip
// writer whose entries may declare any uncompressed size, and builders for the review's probes.
import { Deflate, deflateSync, strToU8, unzipSync } from 'fflate';
import { buildXlsxWorkbook } from '../src/index.ts';

export interface RawEntry {
  readonly name: string;
  /** Deflate data (method 8). */
  readonly data: Uint8Array;
  /** The uncompressed size the zip declares, true or not. */
  readonly size: number;
}

/**
 * Writes a zip from deflated entries, with their declared sizes (CRC left 0; the codec ignores
 * it). With `zip64`, the central directory moves sizes and offsets to zip64 extra fields and the
 * end record to a zip64 end record, as writers do past 4 GiB.
 */
export function rawZip(
  entries: readonly RawEntry[],
  options: { zip64?: boolean } = {},
): Uint8Array {
  const enc = new TextEncoder();
  const z64 = options.zip64 === true;
  const parts: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = enc.encode(entry.name);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(18, entry.data.length, true);
    lv.setUint32(22, entry.size, true);
    lv.setUint16(26, name.length, true);
    local.set(name, 30);
    const extra = z64 ? 28 : 0;
    const central = new Uint8Array(46 + name.length + extra);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 45, true);
    cv.setUint16(6, 45, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(20, z64 ? 0xffffffff : entry.data.length, true);
    cv.setUint32(24, z64 ? 0xffffffff : entry.size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, extra, true);
    cv.setUint32(42, z64 ? 0xffffffff : offset, true);
    central.set(name, 46);
    if (z64) {
      const x = 46 + name.length;
      cv.setUint16(x, 0x0001, true);
      cv.setUint16(x + 2, 24, true);
      cv.setBigUint64(x + 4, BigInt(entry.size), true);
      cv.setBigUint64(x + 12, BigInt(entry.data.length), true);
      cv.setBigUint64(x + 20, BigInt(offset), true);
    }
    parts.push(local, entry.data);
    centrals.push(central);
    offset += local.length + entry.data.length;
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0);
  parts.push(...centrals);
  if (z64) {
    const end64 = new Uint8Array(56 + 20);
    const v = new DataView(end64.buffer);
    v.setUint32(0, 0x06064b50, true);
    v.setBigUint64(4, 44n, true);
    v.setBigUint64(24, BigInt(entries.length), true);
    v.setBigUint64(32, BigInt(entries.length), true);
    v.setBigUint64(40, BigInt(centralSize), true);
    v.setBigUint64(48, BigInt(offset), true);
    v.setUint32(56, 0x07064b50, true);
    v.setBigUint64(64, BigInt(offset + centralSize), true);
    v.setUint32(72, 1, true);
    parts.push(end64);
  }
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, z64 ? 0xffff : entries.length, true);
  ev.setUint16(10, z64 ? 0xffff : entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, z64 ? 0xffffffff : offset, true);
  parts.push(end);
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** The parts of a one-sheet workbook (sheet `Orders`), deflated, with true sizes. */
export function workbookEntries(sharedStrings = false): RawEntry[] {
  const sheets = [{ name: 'Orders', rows: [['HDR', 'PO-1']] }];
  const parts = unzipSync(buildXlsxWorkbook(sheets, { sharedStrings }));
  return Object.entries(parts).map(([name, bytes]) => ({
    name,
    data: deflateSync(bytes),
    size: bytes.length,
  }));
}

/** The workbook with its worksheet replaced: `data` deflated, declaring `size`. */
export function withSheet(data: Uint8Array, size: number): Uint8Array {
  return rawZip(
    workbookEntries().map((e) =>
      e.name === 'xl/worksheets/sheet1.xml' ? { name: e.name, data, size } : e,
    ),
  );
}

/** A worksheet whose text deflates to little: `<worksheet><sheetData>` then `bytes` spaces. */
export function expandingSheet(bytes: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  const deflate = new Deflate({ level: 1 }, (chunk) => chunks.push(chunk));
  deflate.push(strToU8('<worksheet><sheetData>'));
  const step = new Uint8Array(1 << 20).fill(0x20);
  for (let left = bytes; left > 0; left -= step.length) {
    deflate.push(left >= step.length ? step : step.subarray(0, left));
  }
  deflate.push(new Uint8Array(0), true);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** S1: `rows` rows, each holding one boolean cell at column XFD. */
export function wideRowsSheet(rows: number): Uint8Array {
  const body = Array.from(
    { length: rows },
    (_, i) => `<row r="${i + 1}"><c r="XFD${i + 1}" t="b"><v>1</v></c></row>`,
  ).join('');
  return strToU8(`<worksheet><sheetData>${body}</sheetData></worksheet>`);
}

/** S3: the workbook with its worksheet, shared strings and styles each declaring `size` bytes. */
export function claimingParts(size: number): Uint8Array {
  const claims = ['xl/worksheets/sheet1.xml', 'xl/sharedStrings.xml', 'xl/styles.xml'];
  return rawZip(workbookEntries(true).map((e) => (claims.includes(e.name) ? { ...e, size } : e)));
}

/**
 * S6: one shared string of `chars` characters, referenced from column 6 of `rows` HDR rows, after
 * the header row. Stored once, the text the rows refer to is `chars` times `rows`.
 */
export function amplifyingWorkbook(chars: number, rows: number, unit = 'A'): Uint8Array {
  // The builder writes a control character as its `_xHHHH_` escape, as Excel does.
  const big = unit.repeat(chars);
  const header = ['recordType', 'orderNumber', 'orderDate', 'buyer'];
  const body = Array.from({ length: rows }, (_, i) => ['HDR', `PO-${i}`, null, null, null, big]);
  return buildXlsxWorkbook([{ name: 'Orders', rows: [header, ...body] }], { sharedStrings: true });
}
