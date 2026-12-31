// Source files of one directory release: how they are read and checked, and how the archives
// are unpacked into directory members. A UN/EDIFACT directory is a set of PKZIP archives (the
// message directory archive holds one file per message, the segment directory archive the
// segments, and so on) plus a few plain files; `--source` points at a folder holding those files
// as UNECE publishes them, or at the release zip itself. Which member fills which role is
// decided by discovery in @spur/edifact-directory (WP-920); this file only unpacks.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { SpurError } from '@spur/domain';
import {
  type DirectoryMember,
  type Discovery,
  type DiscoveryChoices,
  discoverDirectory,
  type ExpectedSource,
} from '@spur/edifact-directory';
import {
  ARCHIVE_LIMITS,
  type ArchiveBudget,
  type ArchiveLimits,
  archiveBudget,
  readZip,
} from './zip.ts';

export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** What reading the source files already took from the archive limits. */
export interface ArchiveSpend {
  readonly bytes: number;
  readonly members: number;
}

export interface SourceFile {
  name: string;
  sha256: string;
  bytes: Uint8Array;
  /**
   * Set by readSourceFiles: what reading the files took from the archive limits (unpacking a
   * release zip named directly, or fetch-import's downloads). sourceMembers starts its budget
   * here, so the limits hold across the whole tree, not once per read.
   */
  spent?: ArchiveSpend;
}

/**
 * How deep archives inside a source file are unpacked: d01b.zip > EDSD.ZIP > EDSD.01B is two
 * levels. An archive below this depth is passed on unopened (and fills no role).
 */
export const MAX_ARCHIVE_DEPTH = 3;

const isZip = (name: string): boolean => name.toUpperCase().endsWith('.ZIP');

const sourceFile = (name: string, bytes: Uint8Array, spent: ArchiveSpend): SourceFile => ({
  name,
  sha256: sha256(bytes),
  bytes,
  spent,
});

/**
 * Reads the source files: every top-level file of a folder (so service files the user put next
 * to the download are seen), or the entries of a release zip named directly. `budget` is the
 * archive tree's budget: unpacking a release zip spends from it, and the files record what was
 * spent (with what an earlier read, such as fetch-import's downloads, already spent from it).
 */
export function readSourceFiles(
  source: string,
  budget: ArchiveBudget | Readonly<ArchiveLimits> = ARCHIVE_LIMITS,
): SourceFile[] {
  const used: ArchiveBudget = 'limits' in budget ? budget : archiveBudget(budget);
  let names: string[];
  try {
    if (statSync(source).isFile()) {
      const bytes = new Uint8Array(readFileSync(source));
      if (!isZip(source)) return [sourceFile(basename(source), bytes, spend(used))];
      const entries = readZip(bytes, basename(source), used);
      const spent = spend(used);
      return entries.map((e) => sourceFile(basename(e.name), e.data, spent));
    }
    names = readdirSync(source).filter((n) => statSync(join(source, n)).isFile());
  } catch (cause) {
    if (cause instanceof SpurError) throw cause;
    throw new SpurError('NOT_FOUND', `source folder ${source} cannot be read`, { cause });
  }
  const spent = spend(used);
  return names
    .sort()
    .map((name) => sourceFile(name, new Uint8Array(readFileSync(join(source, name))), spent));
}

const spend = (budget: ArchiveBudget): ArchiveSpend =>
  Object.freeze({ bytes: budget.bytes, members: budget.members });

/** Fails when a present file's SHA-256 differs from the manifest or a required one is absent. */
export function verifySources(
  files: readonly SourceFile[],
  expected: readonly ExpectedSource[],
): void {
  const problems: string[] = [];
  for (const want of expected) {
    const file = files.find((f) => f.name === want.name);
    if (file === undefined) {
      if (want.required) problems.push(`${want.name} is missing`);
    } else if (file.sha256 !== want.sha256) {
      problems.push(`${want.name} has SHA-256 ${file.sha256}, the manifest expects ${want.sha256}`);
    }
  }
  for (const file of files) {
    if (!expected.some((e) => e.name === file.name))
      problems.push(`${file.name} is not in the manifest`);
  }
  if (problems.length > 0) {
    throw new SpurError(
      'CONFLICT',
      `source files do not match the manifest: ${problems.join('; ')}`,
      {
        details: { problems },
      },
    );
  }
}

/** A directory member and the top-level source file it came from. */
export interface SourceMember extends DirectoryMember {
  file: string;
  source: string;
}

/**
 * Unpacks the archives, nested ones too, into members labelled with where they sat. One budget
 * covers every archive of every source file, so `limits` (total inflated bytes and entry count,
 * MAX_TOTAL_INFLATED_BYTES and MAX_ARCHIVE_MEMBERS by default) hold across the whole tree;
 * readZip also refuses shared or overlapping entries and unsafe member names. The budget starts
 * from what reading the files already spent (`SourceFile.spent`), so a release zip named
 * directly counts towards the same limits as the archives inside it.
 */
export function sourceMembers(
  files: readonly SourceFile[],
  limits: Readonly<ArchiveLimits> = ARCHIVE_LIMITS,
): SourceMember[] {
  const members: SourceMember[] = [];
  const budget = archiveBudget(limits);
  for (const file of files) {
    budget.bytes = Math.max(budget.bytes, file.spent?.bytes ?? 0);
    budget.members = Math.max(budget.members, file.spent?.members ?? 0);
  }
  const unpack = (file: string, path: string[], bytes: Uint8Array, depth: number): void => {
    for (const entry of readZip(bytes, path.join(' > '), budget)) {
      const steps = [...path, entry.name];
      if (isZip(entry.name) && depth < MAX_ARCHIVE_DEPTH)
        unpack(file, steps, entry.data, depth + 1);
      else members.push({ name: entry.name, content: entry.data, source: steps.join(' > '), file });
    }
  };
  for (const file of files) {
    if (isZip(file.name)) unpack(file.name, [file.name], file.bytes, 1);
    else members.push({ name: file.name, content: file.bytes, source: file.name, file: file.name });
  }
  return members;
}

/** Discovers the directory in the source files (see discoverDirectory for the refusals). */
export function discoverSources(
  files: readonly SourceFile[],
  choices: DiscoveryChoices = {},
): Discovery {
  return discoverDirectory(sourceMembers(files), choices);
}

/** Names of the source files that supplied a role (the manifest's `required`, Q-1144). */
export function roleFiles(discovery: Discovery): Set<string> {
  const found = [...Object.values(discovery.members), ...discovery.messages, ...discovery.codes];
  return new Set(found.map((f) => (f.member as SourceMember).file));
}
