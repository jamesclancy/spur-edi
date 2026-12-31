// WP-920 review change 1: nested-zip unpacking is bounded by total inflated size and member
// count across the whole archive tree, and refuses shared or overlapping entries and unsafe
// member names. Every archive here is small and invented, built in the test.
import { crc32, deflateRawSync } from 'node:zlib';
import { isSpurError, type SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  ARCHIVE_LIMITS,
  MAX_ARCHIVE_MEMBERS,
  MAX_TOTAL_INFLATED_BYTES,
  readZip,
  type SourceFile,
  sourceMembers,
} from '../src/index.ts';
import { buildZip } from './helpers.ts';

const bytesOf = (n: number, char = 'A'): Uint8Array => new TextEncoder().encode(char.repeat(n));
const file = (name: string, bytes: Uint8Array): SourceFile => ({ name, sha256: '', bytes });

const caught = (run: () => unknown): SpurError => {
  try {
    run();
  } catch (error) {
    if (isSpurError(error)) return error;
    throw error;
  }
  throw new Error('expected a refusal');
};

interface RawEntry {
  name: string;
  /** Offset of the local header this central-directory entry points at. */
  local: number;
  method: number;
  crc: number;
  compressed: number;
  size: number;
}

/** Assembles an archive from local-area bytes and hand-written central-directory entries. */
function rawZip(localArea: Uint8Array, entries: readonly RawEntry[]): Uint8Array {
  const centrals: Buffer[] = [];
  for (const e of entries) {
    const name = Buffer.from(e.name, 'latin1');
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(e.method, 10);
    central.writeUInt32LE(e.crc, 16);
    central.writeUInt32LE(e.compressed, 20);
    central.writeUInt32LE(e.size, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(e.local, 42);
    centrals.push(central, name);
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(localArea.length, 16);
  return new Uint8Array(Buffer.concat([localArea, directory, end]));
}

/** One local entry and `copies` central-directory entries that all point at it. */
function sharedEntryZip(data: Uint8Array, copies: number): Uint8Array {
  const zipOne = buildZip([{ name: 'M0', data }]);
  const body = deflateRawSync(data);
  const localArea = zipOne.subarray(0, 30 + 2 + body.length);
  const entries = Array.from({ length: copies }, (_, i) => ({
    name: `M${i}`,
    local: 0,
    method: 8,
    crc: crc32(data),
    compressed: body.length,
    size: data.length,
  }));
  return rawZip(localArea, entries);
}

describe('WP-920 archive tree limits and member safety', () => {
  it('WP-920 REVIEW-1 the named limits are what sourceMembers and readZip use by default', () => {
    expect(ARCHIVE_LIMITS).toEqual({
      maxBytes: MAX_TOTAL_INFLATED_BYTES,
      maxMembers: MAX_ARCHIVE_MEMBERS,
    });
    expect(MAX_TOTAL_INFLATED_BYTES).toBe(256 * 1024 * 1024);
    expect(MAX_ARCHIVE_MEMBERS).toBe(4096);
    // One more tiny member than the default count limit refuses with no limits passed.
    const many = buildZip(
      Array.from({ length: MAX_ARCHIVE_MEMBERS + 1 }, (_, i) => ({
        name: `M${i}`,
        data: new Uint8Array(),
        deflate: false,
      })),
    );
    expect(caught(() => sourceMembers([file('many.zip', many)])).code).toBe('FILE_TOO_LARGE');
    expect(caught(() => readZip(many, 'many.zip')).code).toBe('FILE_TOO_LARGE');
  });

  it('WP-920 REVIEW-1 the reported bomb (40 entries sharing one local entry) is refused', () => {
    const inner = sharedEntryZip(bytesOf(64 * 1024), 40);
    const outer = buildZip([{ name: 'INNER.ZIP', data: inner }]);
    const error = caught(() => sourceMembers([file('outer.zip', outer)]));
    expect(error.code).toBe('PARSE_SYNTAX');
    expect(error.details).toMatchObject({
      file: 'outer.zip > INNER.ZIP',
      member: 'M1',
      reason: 'overlapping-entry',
    });
  });

  it('WP-920 REVIEW-1 an entry whose local data lies inside another entry is refused', () => {
    // Entry B's local header and data are stored inside entry A's data.
    const bData = bytesOf(20, 'B');
    const bLocal = buildZip([{ name: 'B', data: bData, deflate: false }]).subarray(0, 30 + 1 + 20);
    const aLocal = buildZip([{ name: 'A', data: bLocal, deflate: false }]).subarray(
      0,
      30 + 1 + bLocal.length,
    );
    const zip = rawZip(aLocal, [
      { name: 'A', local: 0, method: 0, crc: crc32(bLocal), compressed: 51, size: 51 },
      { name: 'B', local: 31, method: 0, crc: crc32(bData), compressed: 20, size: 20 },
    ]);
    const error = caught(() => readZip(zip, 'nest.zip'));
    expect(error.code).toBe('PARSE_SYNTAX');
    expect(error.details).toMatchObject({
      file: 'nest.zip',
      member: 'B',
      reason: 'overlapping-entry',
    });
  });

  it.each([
    '../../evil/TRSD.96A',
    'dir/../../UNSL.96A',
    '..',
    '/abs/UNSL.96A',
    'C:/x/TRSD.96A',
    'c:TRSD.96A',
    'dir\\TRSD.96A',
    '../',
  ])('WP-920 REVIEW-1 refuses the unsafe member name %s', (name) => {
    const zip = buildZip([{ name, data: bytesOf(3), deflate: false }]);
    const error = caught(() => readZip(zip, 'names.zip'));
    expect(error.code).toBe('PARSE_SYNTAX');
    expect(error.details).toMatchObject({ file: 'names.zip', member: name, reason: 'unsafe-name' });
    expect(caught(() => sourceMembers([file('names.zip', zip)])).code).toBe('PARSE_SYNTAX');
  });

  it('WP-920 REVIEW-1 accepts names with dots that are not .. segments', () => {
    const zip = buildZip([
      { name: 'a..b/TRSD.96A', data: bytesOf(3), deflate: false },
      { name: '...', data: bytesOf(3), deflate: false },
    ]);
    expect(readZip(zip, 'ok.zip').map((e) => e.name)).toEqual(['a..b/TRSD.96A', '...']);
  });

  const fanOut = (): Uint8Array => {
    const inner = (tag: string): Uint8Array =>
      buildZip([1, 2, 3].map((n) => ({ name: `${tag}${n}.96A`, data: bytesOf(10_000) })));
    return buildZip([
      { name: 'A.ZIP', data: inner('A') },
      { name: 'B.ZIP', data: inner('B') },
    ]);
  };

  it('WP-920 REVIEW-1 the member count is limited across the whole archive tree', () => {
    // 2 inner archives + 6 members = 8 entries in the tree.
    const files = [file('fan.zip', fanOut())];
    const limits = { maxBytes: ARCHIVE_LIMITS.maxBytes };
    expect(sourceMembers(files, { ...limits, maxMembers: 8 })).toHaveLength(6);
    const error = caught(() => sourceMembers(files, { ...limits, maxMembers: 7 }));
    expect(error.code).toBe('FILE_TOO_LARGE');
    expect(error.details).toMatchObject({
      file: 'fan.zip > B.ZIP',
      limit: 7,
      reason: 'member-count',
    });
    // The count also runs across separate top-level source files.
    const two = [file('one.zip', fanOut()), file('two.zip', fanOut())];
    expect(caught(() => sourceMembers(two, { ...limits, maxMembers: 15 })).code).toBe(
      'FILE_TOO_LARGE',
    );
    expect(sourceMembers(two, { ...limits, maxMembers: 16 })).toHaveLength(12);
  });

  it('WP-920 REVIEW-1 the member count is checked before any entry is inflated', () => {
    // The first entry is corrupt; the count refusal must come before reading it.
    const zip = buildZip([1, 2, 3].map((n) => ({ name: `M${n}`, data: bytesOf(5) })));
    zip[30 + 2] = (zip[30 + 2] ?? 0) ^ 0xff;
    const error = caught(() => readZip(zip, 'pre.zip', { maxBytes: 1_000_000, maxMembers: 2 }));
    expect(error.code).toBe('FILE_TOO_LARGE');
    expect(error.details).toMatchObject({ file: 'pre.zip', limit: 2, reason: 'member-count' });
  });

  it('WP-920 REVIEW-1 the total inflated size is limited across the whole archive tree', () => {
    // 60,000 inflated bytes of members plus the two small inner archives: no single archive
    // passes 45,000, only the tree does.
    const files = [file('fan.zip', fanOut())];
    expect(sourceMembers(files, { maxBytes: 70_000, maxMembers: 100 })).toHaveLength(6);
    const error = caught(() => sourceMembers(files, { maxBytes: 45_000, maxMembers: 100 }));
    expect(error.code).toBe('FILE_TOO_LARGE');
    expect(error.details).toMatchObject({ file: 'fan.zip > B.ZIP', limit: 45_000 });
    expect(error.details?.reason).toMatch(/^total-bytes/);
  });

  it('WP-920 REVIEW-1 a declared size over the remaining budget refuses before inflating', () => {
    // A stored entry whose declared size (1,000,000) is a lie: without the check before
    // inflating, the size mismatch would be reported instead.
    const data = bytesOf(100);
    const local = buildZip([{ name: 'M', data, deflate: false }]).subarray(0, 30 + 1 + 100);
    const zip = rawZip(local, [
      { name: 'M', local: 0, method: 0, crc: crc32(data), compressed: 100, size: 1_000_000 },
    ]);
    const error = caught(() => readZip(zip, 'declared.zip', { maxBytes: 5_000, maxMembers: 10 }));
    expect(error.code).toBe('FILE_TOO_LARGE');
    expect(error.details).toMatchObject({
      file: 'declared.zip',
      member: 'M',
      limit: 5_000,
      reason: 'total-bytes-declared',
    });
  });

  it('WP-920 REVIEW-1 inflation stops at the remaining budget when the declared size lies', () => {
    // Declares 10 bytes but inflates to 10,000: the budget, not the declared size, bounds it.
    const data = bytesOf(10_000);
    const body = deflateRawSync(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(1, 26);
    const area = new Uint8Array(Buffer.concat([local, Buffer.from('M'), body]));
    const zip = rawZip(area, [
      { name: 'M', local: 0, method: 8, crc: crc32(data), compressed: body.length, size: 10 },
    ]);
    const error = caught(() => readZip(zip, 'liar.zip', { maxBytes: 5_000, maxMembers: 10 }));
    expect(error.code).toBe('FILE_TOO_LARGE');
    expect(error.details).toMatchObject({
      file: 'liar.zip',
      member: 'M',
      limit: 5_000,
      reason: 'total-bytes-inflating',
    });
  });
});
