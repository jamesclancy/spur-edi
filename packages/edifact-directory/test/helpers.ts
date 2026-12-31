// Test helpers: the hand-written fixture directories (invented content in the UNECE D.96A and
// D.01B file layouts), as directory members encoded to code page 437 like the published files.
// Q-1095: no name, description or code meaning in them comes from a UNECE file.
import { readdirSync, readFileSync } from 'node:fs';
import { type DirectoryMember, decodeCp437 } from '../src/index.ts';

export type FixtureRelease = 'D96A' | 'D01B';

const fixtureFolder = (release: FixtureRelease): URL =>
  new URL(`./fixtures/${release.toLowerCase()}/`, import.meta.url);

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

/** Names of the fixture members of a release (D.01B includes the D.96A service files, Q-1117). */
export const fixtureMemberNames = (release: FixtureRelease): string[] =>
  readdirSync(fixtureFolder(release))
    .filter((n) => n.endsWith('.txt'))
    .map((n) => n.slice(0, -'.txt'.length))
    .sort();

/** The fixture release as directory members, member name to code page 437 bytes. */
export function fixtureMembers(
  release: FixtureRelease,
  edit: (member: string, text: string) => string = (_, t) => t,
): Map<string, Uint8Array> {
  return new Map(
    fixtureMemberNames(release).map((m) => [m, encodeCp437(edit(m, fixtureText(m, release)))]),
  );
}

/** Members with a `source` label each, as a reader that unpacked nested archives passes them. */
export function withSources(
  members: ReadonlyMap<string, Uint8Array | string>,
  sourceOf: (member: string) => string,
): DirectoryMember[] {
  return [...members].map(([name, content]) => ({ name, content, source: sourceOf(name) }));
}

const TO_99Z: Record<string, string> = {
  'TRSD.96A': 'EDSD.99Z',
  'TRCD.96A': 'EDCD.99Z',
  'TRED.96A': 'EDED.99Z',
  'UNCL-1.96A': 'UNCL-1.99Z',
  'UNSL.96A': 'UNSL.99Z',
  'D422_D.96A': 'D422_D.99Z',
  'ZZMINI_D.96A': 'ZZMINI_D.99Z',
  'ZZTEST_D.96A': 'ZZTEST_D.99Z',
};

/**
 * An invented release no table knows, D.99Z, in the ED.. naming style with its own syntax rules
 * and service code list: the D96A fixture texts under D.99Z names (invented text only).
 */
export function release99Z(): Map<string, Uint8Array> {
  return new Map(
    [
      ...fixtureMembers('D96A', (_, t) => t.replace('Release      : 96A', 'Release      : 99Z')),
    ].map(([name, bytes]) => [TO_99Z[name] as string, bytes]),
  );
}
