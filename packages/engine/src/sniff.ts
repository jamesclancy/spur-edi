import type { Editype } from '@spur/domain';

const BOM = [0xef, 0xbb, 0xbf];
const WHITE_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);
const PREFIXES: readonly (readonly [string, Editype])[] = [
  ['UNA', 'edifact'],
  ['UNB', 'edifact'],
  ['ISA', 'x12'],
  ['<', 'xml'],
  ['{', 'json'],
  ['[', 'json'],
];

/** Offset of the first byte after a UTF-8 byte order mark and leading white space. */
export function contentStart(bytes: Uint8Array): number {
  let at = BOM.every((b, i) => bytes[i] === b) ? BOM.length : 0;
  while (WHITE_SPACE.has(bytes[at] ?? -1)) at += 1;
  return at;
}

/**
 * The editype the first bytes of a file show (section 8 stage 2), or undefined. A UTF-8 byte order
 * mark and leading white space are skipped.
 */
export function sniffEditype(bytes: Uint8Array): Editype | undefined {
  const at = contentStart(bytes);
  const head = String.fromCharCode(...bytes.subarray(at, at + 3));
  return PREFIXES.find(([prefix]) => head.startsWith(prefix))?.[1];
}
