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
/**
 * Upper bound for the inflated bytes of a whole archive tree (a release zip, the archives inside
 * it and their members together). A real release unpacks to a few tens of MB.
 */
export const MAX_TOTAL_INFLATED_BYTES = 256 * 1024 * 1024;
/** Upper bound for the entries of a whole archive tree; a real release has under a thousand. */
export const MAX_ARCHIVE_MEMBERS = 4096;

export interface ArchiveLimits {
  /** Most inflated bytes across the archive tree. */
  maxBytes: number;
  /** Most central-directory entries across the archive tree, folders and nested archives too. */
  maxMembers: number;
}

export const ARCHIVE_LIMITS: Readonly<ArchiveLimits> = {
  maxBytes: MAX_TOTAL_INFLATED_BYTES,
  maxMembers: MAX_ARCHIVE_MEMBERS,
};

/**
 * What an archive tree has used so far. Pass one budget to every readZip call of a tree so the
 * limits hold across it, not per archive.
 */
export interface ArchiveBudget {
  readonly limits: Readonly<ArchiveLimits>;
  bytes: number;
  members: number;
}

export const archiveBudget = (limits: Readonly<ArchiveLimits> = ARCHIVE_LIMITS): ArchiveBudget => ({
  limits,
  bytes: 0,
  members: 0,
});

const bad = (name: string, message: string): never => {
  throw new SpurError('PARSE_SYNTAX', `${name}: ${message}`, { details: { file: name } });
};

const UNSAFE_NAME_RULE = 'no .. segments, absolute paths, drive letters or backslashes';

/** True for a name with a `..` segment, a leading slash, a drive letter or a backslash. */
const unsafeName = (entryName: string): boolean =>
  entryName.includes('\\') ||
  entryName.startsWith('/') ||
  /^[A-Za-z]:/.test(entryName) ||
  entryName.split('/').includes('..');

const refuse = (
  code: 'PARSE_SYNTAX' | 'FILE_TOO_LARGE',
  name: string,
  message: string,
  details: { member?: string; limit: number | string; reason: string },
): never => {
  throw new SpurError(code, `${name}: ${message}`, { details: { file: name, ...details } });
};

const tooLarge = (name: string, entryName: string, budget: ArchiveBudget, reason: string): never =>
  refuse(
    'FILE_TOO_LARGE',
    name,
    `${entryName} takes the archive tree past ${budget.limits.maxBytes} inflated bytes`,
    { member: entryName, limit: budget.limits.maxBytes, reason },
  );

const entryTooLarge = (name: string, entryName: string): never =>
  refuse('FILE_TOO_LARGE', name, `${entryName} is larger than ${MAX_ENTRY_BYTES} bytes`, {
    member: entryName,
    limit: MAX_ENTRY_BYTES,
    reason: 'entry-bytes',
  });

/**
 * Reads the entries of one archive. `budget` carries the limits across an archive tree; a call
 * without one gets a fresh budget with the default limits.
 */
export function readZip(
  bytes: Uint8Array,
  name = 'archive',
  budget: ArchiveBudget | Readonly<ArchiveLimits> = archiveBudget(),
): ZipEntry[] {
  const used: ArchiveBudget = 'limits' in budget ? budget : archiveBudget(budget);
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
  // Checked before any entry is read: the count is fixed by the end record.
  if (used.members + count > used.limits.maxMembers) {
    refuse(
      'FILE_TOO_LARGE',
      name,
      `${count} entries take the archive tree past ${used.limits.maxMembers} members`,
      { limit: used.limits.maxMembers, reason: 'member-count' },
    );
  }
  used.members += count;
  const entries: ZipEntry[] = [];
  /** Byte ranges (local header and data) already claimed by an entry. */
  const claimed: Array<[number, number]> = [];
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
    if (unsafeName(entryName)) {
      refuse('PARSE_SYNTAX', name, `${entryName} is not a safe member name (${UNSAFE_NAME_RULE})`, {
        member: entryName,
        limit: UNSAFE_NAME_RULE,
        reason: 'unsafe-name',
      });
    }
    if (entryName.endsWith('/')) continue;
    if ((flags & 1) !== 0) bad(name, `${entryName} is encrypted`);
    if (size > MAX_ENTRY_BYTES) entryTooLarge(name, entryName);
    if (local + 30 > bytes.length || view.getUint32(local, true) !== LOCAL) {
      bad(name, `${entryName} has no local header`);
    }
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const end = start + compressed;
    // Two entries sharing or overlapping local data would inflate the same bytes again.
    if (claimed.some(([from, to]) => local < to && from < end)) {
      refuse('PARSE_SYNTAX', name, `${entryName} overlaps the data of another entry`, {
        member: entryName,
        limit: 'one central-directory entry per local entry, no overlap',
        reason: 'overlapping-entry',
      });
    }
    claimed.push([local, end]);
    const remaining = used.limits.maxBytes - used.bytes;
    if (size > remaining) tooLarge(name, entryName, used, 'total-bytes-declared');
    const raw = bytes.subarray(start, end);
    let data: Uint8Array;
    if (method === 0) data = raw;
    else if (method === 8) {
      // Bounded by what the budget has left, not by the declared size alone.
      const budgetBound = remaining <= MAX_ENTRY_BYTES;
      const cap = Math.max(1, Math.min(MAX_ENTRY_BYTES, remaining));
      try {
        data = inflateRawSync(raw, { maxOutputLength: cap });
      } catch (cause) {
        if (!(cause instanceof RangeError)) {
          // A corrupt or truncated stream: zlib's own error, wrapped (AGENTS.md: SpurError).
          throw new SpurError('PARSE_SYNTAX', `${name}: ${entryName} is not valid deflate data`, {
            details: { file: name, member: entryName },
            cause,
          });
        }
        if (budgetBound) tooLarge(name, entryName, used, 'total-bytes-inflating');
        return entryTooLarge(name, entryName);
      }
    } else return bad(name, `${entryName} uses unsupported compression method ${method}`);
    if (data.length !== size || crc32(data) !== crc)
      bad(name, `${entryName} fails its CRC or size check`);
    used.bytes += data.length;
    entries.push({ name: entryName, data: new Uint8Array(data) });
  }
  return entries;
}
