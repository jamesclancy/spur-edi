// How a file holds several documents: the one rule for the mapping test bench, `parseSample` and
// the parse stage (Q-249).
import type { EffectiveGrammar } from '@spur/grammar';
import type { ByteRange } from './codec.ts';

/**
 * True when an EDI file is split at the grammar's `envelope.documentStart` (UNH, ST).
 *
 * SPEC-Q-249: only when that record is a top-level record of the grammar's structure. A grammar
 * whose structure holds the whole interchange (the X12 sample: ISA, then groups holding ST..SE)
 * reads the file as one document.
 */
export function splitsAtDocumentStart(grammar: EffectiveGrammar): boolean {
  const start = grammar.grammar.envelope?.documentStart;
  return (
    start !== undefined &&
    (grammar.grammar.structure ?? []).some((node) => 'record' in node && node.record === start)
  );
}

const WS = new Set([0x20, 0x09, 0x0a, 0x0d]);
const BOM = [0xef, 0xbb, 0xbf];

/**
 * The byte ranges of the elements of a top-level JSON array, or null when the file is not one.
 * Only nesting and strings are tracked; each element is then parsed by the JSON codec, which
 * reports any syntax error in it. A malformed array returns null so the codec reports it whole.
 */
export function jsonArrayRanges(bytes: Uint8Array): ByteRange[] | null {
  let i = BOM.every((b, k) => bytes[k] === b) ? BOM.length : 0;
  while (i < bytes.length && WS.has(bytes[i] as number)) i += 1;
  if (bytes[i] !== 0x5b) return null; // [
  const ranges: ByteRange[] = [];
  let depth = 0;
  let start = i + 1;
  let inString = false;
  let content = false;
  for (i += 1; i < bytes.length; i += 1) {
    const b = bytes[i] as number;
    if (inString) {
      if (b === 0x5c)
        i += 1; // backslash escapes the next byte
      else if (b === 0x22) inString = false;
      continue;
    }
    if (b === 0x22) {
      inString = true;
      content = true;
    } else if (b === 0x7b || b === 0x5b) {
      depth += 1;
      content = true;
    } else if (b === 0x7d || b === 0x5d) {
      if (depth === 0) {
        if (b !== 0x5d) return null;
        if (content) ranges.push({ start, end: i });
        else if (ranges.length > 0) return null; // a trailing comma
        for (i += 1; i < bytes.length; i += 1) if (!WS.has(bytes[i] as number)) return null;
        return ranges;
      }
      depth -= 1;
    } else if (b === 0x2c && depth === 0) {
      if (!content) return null;
      ranges.push({ start, end: i });
      start = i + 1;
      content = false;
    } else if (!WS.has(b)) {
      content = true;
    }
  }
  return null;
}
