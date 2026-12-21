import { SpurError } from '@spur/domain';
import iconv from 'iconv-lite';
import { detectBom } from './bom.ts';
import { type Charset, resolveCharset } from './table.ts';

/** A character the target charset cannot carry (REQ-GRM-009). */
export interface CharsetIssue {
  readonly code: 'FIELD_INVALID';
  readonly message: string;
  /** 0-based UTF-16 index of the character in the encoded text. */
  readonly position: number;
  /** The character, for example `"é"`; payload content, so never log it. */
  readonly character: string;
  /** Code point as `U+00E9`. */
  readonly codePoint: string;
  readonly charset: string;
}

export type EncodeResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly issues: readonly CharsetIssue[] };

export interface EncodeOptions {
  /**
   * Characters allowed in addition to a restricted repertoire, such as a segment suffix
   * (`"\r\n"`) or a separator outside the X12 basic set. They must still be encodable.
   */
  readonly allow?: string;
}

const encodable = new Map<string, Map<string, boolean>>();

function canEncode(charset: Charset, char: string): boolean {
  let cache = encodable.get(charset.encoding);
  if (!cache) {
    cache = new Map();
    encodable.set(charset.encoding, cache);
  }
  let ok = cache.get(char);
  if (ok === undefined) {
    // An unmappable character comes back as a substitute, so a lossless round trip is the test.
    ok = iconv.decode(iconv.encode(char, charset.encoding), charset.encoding) === char;
    cache.set(char, ok);
  }
  return ok;
}

function hex(char: string): string {
  const cp = char.codePointAt(0) as number;
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** Every character of `text` the charset cannot carry, in order. */
export function findUnencodable(
  text: string,
  charset?: string | Charset,
  options: EncodeOptions = {},
): CharsetIssue[] {
  const cs = resolveCharset(charset);
  const allow = options.allow ?? '';
  const issues: CharsetIssue[] = [];
  let position = 0;
  for (const char of text) {
    const inRepertoire = !cs.repertoire || cs.repertoire.has(char) || allow.includes(char);
    if (!inRepertoire || !canEncode(cs, char)) {
      issues.push({
        code: 'FIELD_INVALID',
        message: `Character ${hex(char)} at position ${position} is outside charset ${cs.id}`,
        position,
        character: char,
        codePoint: hex(char),
        charset: cs.id,
      });
    }
    position += char.length;
  }
  return issues;
}

/**
 * Encodes text in the charset (UTF-8 when none is given). A character the charset cannot carry
 * is reported, never replaced (REQ-GRM-009).
 */
export function encode(
  text: string,
  charset?: string | Charset,
  options: EncodeOptions = {},
): EncodeResult {
  const cs = resolveCharset(charset);
  const issues = findUnencodable(text, cs, options);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, bytes: Uint8Array.from(iconv.encode(text, cs.encoding)) };
}

/** As `encode`, but throws a `FIELD_INVALID` SpurError for the first bad character. */
export function encodeOrThrow(
  text: string,
  charset?: string | Charset,
  options: EncodeOptions = {},
): Uint8Array {
  const result = encode(text, charset, options);
  if (result.ok) return result.bytes;
  const first = result.issues[0] as CharsetIssue;
  throw new SpurError('FIELD_INVALID', first.message, {
    details: { position: first.position, codePoint: first.codePoint, charset: first.charset },
  });
}

/**
 * Decodes bytes. A UTF-8 or UTF-16 byte order mark is stripped and decides the encoding;
 * otherwise the charset is used, and UTF-8 when none is given (REQ-GRM-009). Bytes the charset
 * does not define fail with `PARSE_SYNTAX` instead of becoming replacement characters.
 */
export function decode(bytes: Uint8Array, charset?: string | Charset): string {
  const bom = detectBom(bytes);
  const cs = bom ? resolveCharset(bom.bom) : resolveCharset(charset);
  const body = bom ? bytes.subarray(bom.length) : bytes;
  const text = iconv.decode(body, cs.encoding, { stripBOM: false });
  const replacement = text.indexOf('\uFFFD');
  if (replacement !== -1 && !sameBytes(iconv.encode(text, cs.encoding), body)) {
    throw new SpurError(
      'PARSE_SYNTAX',
      `Input is not valid ${cs.id}: undefined byte sequence near character ${replacement}`,
      { details: { charset: cs.id, position: replacement } },
    );
  }
  return text;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
