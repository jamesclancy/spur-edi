// Test helpers: the hand-written fixture directories (invented content in the UNECE D.96A and
// D.01B file layouts), encoded to code page 437 and packed into ZIP archives like the published
// releases. Q-1095: no name, description or code meaning in them comes from a UNECE file.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { decodeCp437, RELEASES, type ReleaseConfig } from '../src/index.ts';

export type FixtureRelease = 'D96A' | 'D01B';

const fixtureFolder = (release: FixtureRelease): URL =>
  new URL(
    `../../../packages/edifact-directory/test/fixtures/${release.toLowerCase()}/`,
    import.meta.url,
  );

/** Fixture file text (UTF-8 in the repository), by directory member name. */
export const fixtureText = (member: string, release: FixtureRelease = 'D96A'): string =>
  readFileSync(new URL(`${member}.txt`, fixtureFolder(release)), 'utf8');

const CP437 = new Map<string, number>();
for (let byte = 0x80; byte < 256; byte++) CP437.set(decodeCp437(Uint8Array.of(byte)), byte);

/** Encodes text to code page 437 bytes with CRLF line ends, as the directory ships. */
export function encodeCp437(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text.replace(/\n/g, '\r\n')) {
    const code = char.charCodeAt(0);
    const byte = code < 0x80 ? code : CP437.get(char);
    if (byte === undefined) throw new Error(`no code page 437 byte for ${char}`);
    out.push(byte);
  }
  return Uint8Array.from(out);
}

export interface ZipInput {
  name: string;
  data: Uint8Array;
  /** Default true: deflate; false stores the bytes. */
  deflate?: boolean;
}

/** Builds a ZIP archive (no ZIP64, no encryption). */
export function buildZip(entries: readonly ZipInput[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'latin1');
    const deflate = entry.deflate ?? true;
    const body = deflate ? deflateRawSync(entry.data) : Buffer.from(entry.data);
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(deflate ? 8 : 0, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

/** Archive name to the directory members it holds, per release, as each release ships. */
export const FIXTURE_ARCHIVES: Record<FixtureRelease, Record<string, string[]>> = {
  D96A: {
    'PART4_D.ZIP': ['D422_D.96A'],
    'TRCD.ZIP': ['TRCD.96A'],
    'TRED.ZIP': ['TRED.96A'],
    'TRMD.ZIP': ['ZZMINI_D.96A', 'ZZTEST_D.96A'],
    'TRSD.ZIP': ['TRSD.96A'],
    'UNCL.ZIP': ['UNCL-1.96A'],
    'UNSL.ZIP': ['UNSL.96A'],
  },
  D01B: {
    'EDCD.ZIP': ['EDCD.01B'],
    'EDED.ZIP': ['EDED.01B'],
    'EDMD.ZIP': ['ZZORDR_D.01B'],
    'EDSD.ZIP': ['EDSD.01B'],
    'PART4_D.ZIP': ['D422_D.96A'],
    'UNCL.ZIP': ['UNCL.01B'],
    'UNSL.ZIP': ['UNSL.96A'],
  },
};

/**
 * A release without its known source and manifest checksums: the invented fixtures are a
 * different download, so a first import of them must not be checked against the real one.
 */
export function fixtureConfig(release: FixtureRelease): ReleaseConfig {
  const {
    sources: _sources,
    manifestSha256: _manifest,
    ...rest
  } = RELEASES[release] as ReleaseConfig;
  return rest;
}

/** The D96A fixture release (see fixtureConfig). */
export const config: ReleaseConfig = fixtureConfig('D96A');

export const tempDir = (prefix: string): string =>
  mkdtempSync(join(tmpdir(), `spur-wp111-${prefix}-`));

/** Source files of the fixture release, by top-level name; `edit` may change a member's text. */
export function fixtureSourceBytes(
  edit: (member: string, text: string) => string = (_, t) => t,
  release: FixtureRelease = 'D96A',
): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const [archive, members] of Object.entries(FIXTURE_ARCHIVES[release])) {
    files.set(
      archive,
      buildZip(
        members.map((m) => ({ name: m, data: encodeCp437(edit(m, fixtureText(m, release))) })),
      ),
    );
  }
  // D.96A ships a README.TXT; D.01B does not.
  if (release === 'D96A') files.set('README.TXT', encodeCp437('Invented fixture release.\n'));
  return files;
}

/** Writes the fixture release into a new temporary folder and returns it. */
export function writeFixtureSources(
  edit?: (member: string, text: string) => string,
  release: FixtureRelease = 'D96A',
): string {
  const dir = tempDir('src');
  mkdirSync(dir, { recursive: true });
  for (const [name, bytes] of fixtureSourceBytes(edit, release))
    writeFileSync(join(dir, name), bytes);
  return dir;
}
