import type { FieldAddress } from './ast.ts';
import {
  expect,
  readName,
  readPositiveInt,
  type Scanner,
  scanner,
  syntaxError,
} from './scanner.ts';

/** `fieldAddr := ID ('[' INT ']')? ('.' ID)?` read from the scanner's position. */
export function readFieldAddress(s: Scanner): FieldAddress {
  const field = readName(s, 'a field id');
  let repeat: number | undefined;
  if (s.text[s.pos] === '[') {
    s.pos += 1;
    repeat = readPositiveInt(s, 'a repeat number');
    expect(s, ']');
  }
  let sub: string | undefined;
  if (s.text[s.pos] === '.') {
    s.pos += 1;
    sub = readName(s, 'a sub-field id');
  }
  return Object.freeze({
    field,
    ...(repeat === undefined ? {} : { repeat }),
    ...(sub === undefined ? {} : { sub }),
  });
}

/**
 * Parses a field address: `1004`, `C002.1001`, `C516[1].5025` or `1004[2]` (section 9). Throws
 * `SpurError` `MAPPING_ERROR` naming the column of the first error.
 */
export function parseFieldAddress(text: string): FieldAddress {
  const s = scanner('field address', text);
  const address = readFieldAddress(s);
  if (s.pos !== text.length) throw syntaxError(s, 'unexpected character');
  return address;
}
