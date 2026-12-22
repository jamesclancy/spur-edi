// Incremental line reading for fixed-width input (REQ-GRM-005): lines are cut from the bytes one at
// a time, so no decoded copy of the whole file is held. LF and CRLF both end a line.
import { SpurError } from '@spur/domain';
import {
  type Charset,
  decode,
  detectBom,
  encodeOrThrow,
  resolveCharset,
} from '../../charset/index.ts';

/** One line of the input, without its line ending. */
export interface Line {
  /** 1-based line number. */
  readonly number: number;
  /** 0-based byte offset of the line's first byte in the input. */
  readonly offset: number;
  /** The decoded text, or the `PARSE_SYNTAX` error that decoding raised. */
  readonly text?: string;
  readonly error?: SpurError;
}

/** Characters encoded for the reader itself; allowed even in a restricted repertoire. */
const OWN = { allow: '\r\n ' };

const startsWith = (bytes: Uint8Array, at: number, pattern: Uint8Array): boolean => {
  if (at + pattern.length > bytes.length) return false;
  for (let i = 0; i < pattern.length; i++) if (bytes[at + i] !== pattern[i]) return false;
  return true;
};

/**
 * Plain UTF-16 without a byte order mark is read as big-endian (RFC 2781 section 4.3), the same
 * order for splitting lines and for decoding each one, so no line's byte order is guessed.
 * SPEC-Q-210: the conservative reading; our writer always puts a BOM in front of UTF-16.
 */
function byteOrdered(charset: Charset): Charset {
  const name = charset.encoding.toLowerCase().replace(/[^a-z0-9]/g, '');
  return name === 'utf16' ? { ...charset, encoding: 'utf-16be' } : charset;
}

/**
 * One character the reader looks for, without the byte order mark that some encodings (iconv-lite's
 * `utf-16`) put in front of every encoded string: it would never match inside the input.
 */
function own(char: string, cs: Charset): Uint8Array {
  const bytes = encodeOrThrow(char, cs, OWN);
  const bom = detectBom(bytes);
  return bom === undefined ? bytes : bytes.subarray(bom.length);
}

/**
 * Reads the lines of `input` in the grammar's charset. A leading byte order mark is skipped and
 * decides the encoding (REQ-GRM-009). A final line ending does not start another line.
 */
export function* readLines(input: Uint8Array, charset: Charset): Generator<Line> {
  const bom = detectBom(input);
  const cs = bom === undefined ? byteOrdered(charset) : resolveCharset(bom.bom);
  const lf = own('\n', cs);
  const cr = own('\r', cs);
  // Lines are decoded one by one; a space in front keeps `decode` from reading a line that
  // happens to start with byte order mark bytes as a BOM.
  const space = own(' ', cs);
  const unit = lf.length;
  let number = 0;
  let start = bom?.length ?? 0;
  const line = (end: number): Line => {
    number++;
    const offset = start;
    let stop = end;
    if (stop - cr.length >= offset && startsWith(input, stop - cr.length, cr)) stop -= cr.length;
    const body = input.subarray(offset, stop);
    const prefixed = new Uint8Array(space.length + body.length);
    prefixed.set(space);
    prefixed.set(body, space.length);
    try {
      return { number, offset, text: decode(prefixed, cs).slice(1) };
    } catch (error) {
      if (error instanceof SpurError) return { number, offset, error };
      /* v8 ignore next */
      throw error;
    }
  };
  for (let at = start; at + unit <= input.length; at += unit) {
    if (!startsWith(input, at, lf)) continue;
    yield line(at);
    start = at + unit;
  }
  if (start < input.length) yield line(input.length);
}
