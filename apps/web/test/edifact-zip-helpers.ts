// Test helpers for the browser directory reader (WP-917): directory zips built in the test from
// the shared parser's invented fixture texts (WP-915, Q-1095), and byte patches that make an
// archive lie about itself. No UNECE file or text is read or committed (AC6).
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { decodeCp437 } from '@spur/edifact-directory';
import { zipSync } from 'fflate';

export type Release = 'D96A' | 'D01B';

const FIXTURES = resolve(process.cwd(), '../../packages/edifact-directory/test/fixtures');

const CP437 = new Map<string, number>();
for (let byte = 0x80; byte < 256; byte++) CP437.set(decodeCp437(Uint8Array.of(byte)), byte);

/** Text to code page 437 bytes with CRLF line ends, as the directory ships. */
export function cp437(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text.replace(/\n/g, '\r\n')) {
    const code = char.charCodeAt(0);
    const byte = code < 0x80 ? code : CP437.get(char);
    if (byte === undefined) throw new Error(`no code page 437 byte for ${char}`);
    out.push(byte);
  }
  return Uint8Array.from(out);
}

/** The invented fixture members of a release, member name to bytes. */
export function fixtureMembers(
  release: Release,
  edit: (member: string, text: string) => string = (_, text) => text,
): Record<string, Uint8Array> {
  const folder = resolve(FIXTURES, release.toLowerCase());
  const members: Record<string, Uint8Array> = {};
  for (const file of readdirSync(folder)
    .filter((f) => f.endsWith('.txt'))
    .sort()) {
    const member = file.slice(0, -'.txt'.length);
    members[member] = cp437(edit(member, readFileSync(resolve(folder, file), 'utf8')));
  }
  return members;
}

export const zip = (entries: Record<string, Uint8Array>): Uint8Array => zipSync(entries);

/** Each member in a zip of its own, named by the archive UNECE ships it in. */
export function nested(
  members: Record<string, Uint8Array>,
  archiveOf: (member: string) => string,
): Record<string, Uint8Array> {
  const archives = new Map<string, Record<string, Uint8Array>>();
  for (const [name, bytes] of Object.entries(members)) {
    const archive = archiveOf(name);
    archives.set(archive, { ...(archives.get(archive) ?? {}), [name]: bytes });
  }
  return Object.fromEntries([...archives].map(([name, content]) => [name, zip(content)]));
}

/** The archive a member ships in: `EDSD.01B` in `EDSD.ZIP`, messages in `EDMD.ZIP`/`TRMD.ZIP`. */
export function archiveOf(member: string): string {
  if (member.startsWith('D422')) return 'PART4_D.ZIP';
  const message = /^[A-Z]{6}_D\.(\w+)$/.exec(member);
  if (message) return message[1] === '96A' ? 'TRMD.ZIP' : 'EDMD.ZIP';
  return `${member.split(/[.-]/)[0]}.ZIP`;
}

export const file = (name: string, bytes: Uint8Array) => ({ name, bytes });

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function eocdOf(b: Uint8Array): number {
  for (let at = b.length - 22; at >= 0; at--)
    if (view(b).getUint32(at, true) === 0x06054b50) return at;
  throw new Error('no end of central directory');
}

/** Rewrites fields of the central directory entry at `index` (sizes, flags, method). */
export function patchEntry(
  source: Uint8Array,
  index: number,
  patch: { size?: number; compressedSize?: number; flags?: number; method?: number },
): Uint8Array {
  const b = source.slice();
  const v = view(b);
  const eocd = eocdOf(b);
  let at = v.getUint32(eocd + 16, true);
  for (let i = 0; i < index; i++) {
    at += 46 + v.getUint16(at + 28, true) + v.getUint16(at + 30, true) + v.getUint16(at + 32, true);
  }
  if (patch.flags !== undefined) v.setUint16(at + 8, patch.flags, true);
  if (patch.method !== undefined) v.setUint16(at + 10, patch.method, true);
  if (patch.compressedSize !== undefined) v.setUint32(at + 20, patch.compressedSize, true);
  if (patch.size !== undefined) v.setUint32(at + 24, patch.size, true);
  return b;
}

/** Rewrites the end of central directory record's entry count (both fields). */
export function patchEntryCount(source: Uint8Array, count: number): Uint8Array {
  const b = source.slice();
  const eocd = eocdOf(b);
  view(b).setUint16(eocd + 8, count, true);
  view(b).setUint16(eocd + 10, count, true);
  return b;
}

/** A stand-in program: an `MZ` header and some bytes, then optionally zip data (an SFX). */
export function exe(zipData?: Uint8Array): Uint8Array {
  const program = new Uint8Array(4096).map((_, i) => (i * 31) & 0xff);
  program[0] = 0x4d;
  program[1] = 0x5a;
  if (zipData === undefined) return program;
  const out = new Uint8Array(program.length + zipData.length);
  out.set(program);
  out.set(zipData, program.length);
  return out;
}
