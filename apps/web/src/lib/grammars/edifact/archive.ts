// Unpacks the files a user picked into directory members, in memory only (WP-917 deliverable 1).
// Zips are opened inside zips up to the nesting limit. Only archives and the entries WP-920's
// `isDirectoryMemberName` accepts are decompressed, so this module keeps no list of releases or
// member names. A `.EXE` is opened only as zip data found in its bytes (a self-extracting
// archive); it is never run. The download's own `PKUNZIP.EXE` is a program, not an archive, and
// is passed over unread (SPEC-Q-1138, decided by the spec owner: see its Decision section).
import { type DirectoryMember, isDirectoryMemberName } from '@spur/edifact-directory';
import { Budget, DEFAULT_LIMITS, type ReadLimits, refuse } from './limits';
import { normaliseEntryName } from './names';
import { extractEntry, readZipDirectory, type ZipEntry } from './zip';

export interface PickedFile {
  name: string;
  bytes: Uint8Array;
}

/** A member for discovery: `content` is its bytes; `source` says where it sat in the archives. */
export interface Member extends DirectoryMember {
  content: Uint8Array;
  source: string;
}

export interface IgnoredEntry {
  /** The entry name as stored (control characters shown as `?`). */
  name: string;
  source: string;
  /** Unsafe names and programs here; interactive and other-release members from WP-920. */
  reason: 'unsafe-name' | 'program' | 'interactive' | 'other-release';
}

/** A file to hash for the checksum report: each picked file and each archive directly in one. */
export interface Hashable {
  name: string;
  bytes: Uint8Array;
}

export interface Unpacked {
  members: Member[];
  ignored: IgnoredEntry[];
  hashable: Hashable[];
}

// SPEC-Q-1138 (decided): PKUNZIP.EXE is passed over; any other .EXE without zip data is refused.
/** Programs shipped beside the directory files that are never read (Q-1117). */
const PROGRAMS: ReadonlySet<string> = new Set(['PKUNZIP.EXE']);

export const EXE_WITHOUT_ZIP =
  'holds no zip data that can be read here. Extract it with a trusted tool on your computer, ' +
  'then pick the files it produced.';

const isArchive = (key: string): boolean => key.endsWith('.ZIP') || key.endsWith('.EXE');

export function unpack(
  files: readonly PickedFile[],
  limits: ReadLimits = DEFAULT_LIMITS,
): Unpacked {
  const budget = new Budget(limits);
  const result: Unpacked = { members: [], ignored: [], hashable: [] };

  const tooDeep = (label: string): never =>
    refuse('depth', `${label} nests archives more than ${limits.depth} deep`, label);

  const open = (bytes: Uint8Array, label: string, depth: number, exe: boolean): void => {
    if (depth > limits.depth) tooDeep(label);
    const directory = readZipDirectory(bytes, label, budget);
    if (directory === null) {
      if (exe) refuse('exe-without-zip', `${label} ${EXE_WITHOUT_ZIP}`, label);
      refuse('not-a-zip', `${label} is not a zip archive`, label);
    }
    // Every wanted entry's declared sizes are checked before the first one is inflated.
    const wanted: { entry: ZipEntry; key: string; path: string; source: string }[] = [];
    for (const entry of directory.entries) {
      const name = normaliseEntryName(entry.name);
      if (name.kind === 'folder') continue;
      if (name.kind === 'unsafe') {
        const shown = printable(entry.name);
        result.ignored.push({ name: shown, source: `${label} > ${shown}`, reason: 'unsafe-name' });
        continue;
      }
      const source = `${label} > ${name.path}`;
      if (PROGRAMS.has(name.key))
        result.ignored.push({ name: name.key, source, reason: 'program' });
      else if (isArchive(name.key) || isDirectoryMemberName(name.key)) {
        if (isArchive(name.key) && depth + 1 > limits.depth) tooDeep(source);
        budget.reserve(entry.size, entry.compressedSize, source);
        wanted.push({ entry, key: name.key, path: name.path, source });
      }
    }
    for (const { entry, key, path, source } of wanted) {
      const content = extractEntry(bytes, entry, source);
      if (isArchive(key)) {
        if (depth === 1) result.hashable.push({ name: key, bytes: content });
        open(content, source, depth + 1, key.endsWith('.EXE'));
      } else result.members.push({ name: path, content, source });
    }
  };

  for (const file of files) {
    const name = normaliseEntryName(file.name);
    const key = name.kind === 'member' ? name.key : file.name.toUpperCase();
    budget.reserve(file.bytes.length, file.bytes.length, file.name);
    result.hashable.push({ name: file.name, bytes: file.bytes });
    if (isArchive(key)) {
      open(file.bytes, file.name, 1, key.endsWith('.EXE'));
    } else if (isDirectoryMemberName(key)) {
      result.members.push({ name: file.name, content: file.bytes, source: file.name });
    } else {
      refuse('not-a-zip', `${file.name} is neither a zip archive nor a directory file`, file.name);
    }
  }
  return result;
}

/** An entry name fit to show: control characters such as NUL become `?`. */
const printable = (name: string): string =>
  [...name].map((c) => (c.charCodeAt(0) < 0x20 ? '?' : c)).join('');
