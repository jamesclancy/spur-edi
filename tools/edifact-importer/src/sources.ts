// Source files of one directory release: how they are read and checked, and how the archives
// are unpacked into directory members. The D.96A directory is a set of PKZIP archives (TRMD.ZIP
// holds one file per message, TRSD.ZIP the segments, and so on) plus a few plain files;
// `--source <dir>` points at a folder holding those files as UNECE publishes them. The release
// configurations and the parsing live in @spur/edifact-directory (WP-915).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SpurError } from '@spur/domain';
import {
  type DirectoryTexts,
  type ExpectedSource,
  type ReleaseConfig,
  readDirectoryMembers,
} from '@spur/edifact-directory';
import { readZip } from './zip.ts';

export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

export interface SourceFile {
  name: string;
  sha256: string;
  bytes: Uint8Array;
}

/** Reads the release's source files from `dir` (names matched without regard to case). */
export function readSourceFiles(dir: string, config: ReleaseConfig): SourceFile[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => statSync(join(dir, n)).isFile());
  } catch (cause) {
    throw new SpurError('NOT_FOUND', `source folder ${dir} cannot be read`, { cause });
  }
  const byUpper = new Map(names.map((n) => [n.toUpperCase(), n]));
  const files: SourceFile[] = [];
  const missing: string[] = [];
  for (const wanted of [...config.required, ...config.optional]) {
    const actual = byUpper.get(wanted.toUpperCase());
    if (actual === undefined) {
      if (config.required.includes(wanted)) missing.push(wanted);
      continue;
    }
    const bytes = new Uint8Array(readFileSync(join(dir, actual)));
    files.push({ name: wanted, sha256: sha256(bytes), bytes });
  }
  if (missing.length > 0) {
    throw new SpurError('NOT_FOUND', `source folder ${dir} lacks ${missing.join(', ')}`, {
      details: { missing },
    });
  }
  return files;
}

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

/** Unpacks the archives and picks the directory files by their UNECE names. */
export function directoryTexts(
  files: readonly SourceFile[],
  config: ReleaseConfig,
): DirectoryTexts {
  const members = new Map<string, Uint8Array>();
  for (const file of files) {
    if (file.name.toUpperCase().endsWith('.ZIP')) {
      for (const entry of readZip(file.bytes, file.name)) members.set(entry.name, entry.data);
    } else {
      members.set(file.name, file.bytes);
    }
  }
  return readDirectoryMembers(members, config);
}
