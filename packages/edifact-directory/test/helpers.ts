// Test helpers: the hand-written fixture directories (invented content in the UNECE D.96A and
// D.01B file layouts), as directory members encoded to code page 437 like the published files.
// Q-1095: no name, description or code meaning in them comes from a UNECE file.
import { readdirSync, readFileSync } from 'node:fs';
import { decodeCp437 } from '../src/index.ts';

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

/** Names of the fixture members of a release (D.01B includes the borrowed D.96A service files). */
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
