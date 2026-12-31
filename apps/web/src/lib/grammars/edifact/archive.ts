// Unpacks the files a user picked into directory members, in memory only (WP-917 deliverable 1).
// Zips are opened inside zips up to the nesting limit. A `.EXE` is opened only as zip data found
// in its bytes (a self-extracting archive); it is never run. The download's own `PKUNZIP.EXE` is
// a program, not an archive, and is passed over unread (Q-1117, SPEC-Q-1138).
import { RELEASES } from '@spur/edifact-directory';
import { Budget, DEFAULT_LIMITS, type ReadLimits, refuse } from './limits';
import { normaliseEntryName } from './names';
import { extractEntry, readZipDirectory, type ZipEntry } from './zip';

export interface PickedFile {
  name: string;
  bytes: Uint8Array;
}

export interface Member {
  /** Upper-case member name, e.g. `EDSD.01B`. */
  key: string;
  bytes: Uint8Array;
  /** Where it came from, e.g. `d01b.zip > EDSD.ZIP > EDSD.01B`. */
  source: string;
}

export interface IgnoredEntry {
  source: string;
  reason: 'unsafe-name' | 'program';
}

export interface Unpacked {
  members: Member[];
  ignored: IgnoredEntry[];
}

// SPEC-Q-1138: PKUNZIP.EXE is passed over; any other .EXE without zip data is refused.
/** Programs shipped beside the directory files that are never read (Q-1117). */
const PROGRAMS: ReadonlySet<string> = new Set(['PKUNZIP.EXE']);

export const EXE_WITHOUT_ZIP =
  'holds no zip data that can be read here. Extract it with a trusted tool on your computer, ' +
  'then pick the files it produced.';

/** Member names a release reads end in its release code, e.g. `.96A` or `.01B`. */
const MEMBER_SUFFIXES = Object.values(RELEASES).map((config) => `.${config.release}`);
const isDirectoryMember = (key: string): boolean => MEMBER_SUFFIXES.some((s) => key.endsWith(s));
const isArchive = (key: string): boolean => key.endsWith('.ZIP') || key.endsWith('.EXE');

export function unpack(
  files: readonly PickedFile[],
  limits: ReadLimits = DEFAULT_LIMITS,
): Unpacked {
  const budget = new Budget(limits);
  const result: Unpacked = { members: [], ignored: [] };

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
    const wanted: { entry: ZipEntry; key: string; source: string }[] = [];
    for (const entry of directory.entries) {
      const name = normaliseEntryName(entry.name);
      if (name.kind === 'folder') continue;
      if (name.kind === 'unsafe') {
        result.ignored.push({
          source: `${label} > ${printable(entry.name)}`,
          reason: 'unsafe-name',
        });
        continue;
      }
      const source = `${label} > ${name.path}`;
      if (PROGRAMS.has(name.key)) result.ignored.push({ source, reason: 'program' });
      else if (isArchive(name.key) || isDirectoryMember(name.key)) {
        if (isArchive(name.key) && depth + 1 > limits.depth) tooDeep(source);
        budget.reserve(entry.size, entry.compressedSize, source);
        wanted.push({ entry, key: name.key, source });
      }
    }
    for (const { entry, key, source } of wanted) {
      const content = extractEntry(bytes, entry, source);
      if (isArchive(key)) open(content, source, depth + 1, key.endsWith('.EXE'));
      else result.members.push({ key, bytes: content, source });
    }
  };

  for (const file of files) {
    const name = normaliseEntryName(file.name);
    const key = name.kind === 'member' ? name.key : file.name.toUpperCase();
    budget.reserve(file.bytes.length, file.bytes.length, file.name);
    if (isArchive(key)) {
      open(file.bytes, file.name, 1, key.endsWith('.EXE'));
    } else if (isDirectoryMember(key)) {
      result.members.push({ key, bytes: file.bytes, source: file.name });
    } else {
      refuse('not-a-zip', `${file.name} is neither a zip archive nor a directory file`, file.name);
    }
  }
  return result;
}

/** An entry name fit to show: control characters such as NUL become `?`. */
const printable = (name: string): string =>
  [...name].map((c) => (c.charCodeAt(0) < 0x20 ? '?' : c)).join('');
