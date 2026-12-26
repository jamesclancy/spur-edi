import type { Editype } from '@spur/domain';

const BOM = [0xef, 0xbb, 0xbf];
const WHITE_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);
/** Text prefixes, after a byte order mark and white space; `template` is never sniffed (CR-043). */
const PREFIXES: readonly (readonly [string, Editype])[] = [
  ['UNA', 'edifact'],
  ['UNB', 'edifact'],
  ['ISA', 'x12'],
  ['STX=', 'tradacoms'],
  ['<', 'xml'],
  ['{', 'json'],
  ['[', 'json'],
];
// SPEC-Q-790: these count only at offset 0, never after a byte order mark or white space.
/** Prefixes that must start the file at offset 0 (CR-043 point 5): the IDoc control record, the zip signature. */
const AT_ZERO: readonly (readonly [string, Editype])[] = [
  ['EDI_DC40', 'idoc'],
  ['PK\x03\x04', 'xlsx'],
];
const LONGEST = Math.max(...[...PREFIXES, ...AT_ZERO].map(([prefix]) => prefix.length));

const headAt = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(...bytes.subarray(at, at + LONGEST));

/** Offset of the first byte after a UTF-8 byte order mark and leading white space. */
export function contentStart(bytes: Uint8Array): number {
  let at = BOM.every((b, i) => bytes[i] === b) ? BOM.length : 0;
  while (WHITE_SPACE.has(bytes[at] ?? -1)) at += 1;
  return at;
}

/**
 * The editype the first bytes of a file show (section 8 stage 2, CR-043 point 5), or undefined.
 * Text prefixes may follow a UTF-8 byte order mark and leading white space; `EDI_DC40` and the
 * zip signature `PK\x03\x04` must be at offset 0.
 */
export function sniffEditype(bytes: Uint8Array): Editype | undefined {
  const first = headAt(bytes, 0);
  const binary = AT_ZERO.find(([prefix]) => first.startsWith(prefix));
  if (binary !== undefined) return binary[1];
  const head = headAt(bytes, contentStart(bytes));
  return PREFIXES.find(([prefix]) => head.startsWith(prefix))?.[1];
}
