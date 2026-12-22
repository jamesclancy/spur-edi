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
    // No BOM either way: a stripped BOM would make U+FEFF itself look unencodable.
    const bytes = iconv.encode(char, charset.encoding, { addBOM: false });
    ok = iconv.decode(bytes, charset.encoding, { stripBOM: false }) === char;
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

const bomLike = new Map<string, boolean>();

/**
 * The issue for a U+FEFF that would be the first character of a written document, when the
 * charset writes it as bytes that our readers take for a byte order mark and strip (UTF-8 and the
 * UTF-16 family). Such a character would be lost on read without a trace, so it is reported as
 * `FIELD_INVALID` rather than written. SPEC-Q-209: the conservative reading; the writers never
 * add a BOM of their own in front of it.
 */
export function leadingBomIssue(
  text: string,
  charset?: string | Charset,
): CharsetIssue | undefined {
  if (!text.startsWith('\uFEFF')) return undefined;
  const cs = resolveCharset(charset);
  let readsAsBom = bomLike.get(cs.encoding);
  if (readsAsBom === undefined) {
    const bytes = Uint8Array.from(iconv.encode('\uFEFF', cs.encoding, { addBOM: false }));
    readsAsBom = detectBom(bytes) !== undefined;
    bomLike.set(cs.encoding, readsAsBom);
  }
  if (!readsAsBom) return undefined;
  return {
    code: 'FIELD_INVALID',
    message: `Character U+FEFF at position 0 starts the document and would be read back as a byte order mark in charset ${cs.id}`,
    position: 0,
    character: '\uFEFF',
    codePoint: 'U+FEFF',
    charset: cs.id,
  };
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

/** Bytes per code unit for fixed-width Unicode encodings; 1 for every other encoding. */
function codeUnitSize(encoding: string): number {
  if (/^(utf-?16|ucs-?2)/i.test(encoding)) return 2;
  if (/^(utf-?32|ucs-?4)/i.test(encoding)) return 4;
  return 1;
}

/** Unicode encodings, the only ones that can carry a real U+FFFD. */
function carriesReplacement(encoding: string): boolean {
  return /^(utf|ucs|cesu|gb-?18030)/i.test(encoding);
}

/** `position` as the message counts it; `offset` is the 0-based byte offset in the input. */
function syntaxError(cs: Charset, reason: string, position: number, offset: number): SpurError {
  return new SpurError('PARSE_SYNTAX', `Input is not valid ${cs.id}: ${reason}`, {
    details: { charset: cs.id, position, offset },
  });
}

// The Node `Buffer`, reached through the global object: edi-core compiles without Node types and
// may run where there is none, and then iconv-lite alone decodes.
const NodeBuffer = (
  globalThis as unknown as {
    Buffer?: { from(buffer: ArrayBufferLike, offset: number, length: number): Uint8Array };
  }
).Buffer;

/**
 * `bytes` as a Node Buffer over the same memory. iconv-lite copies any input that is not a Buffer,
 * which for a 50 MB file is one more copy of it at peak (REQ-GRM-005).
 */
function view(bytes: Uint8Array): Uint8Array {
  return NodeBuffer === undefined
    ? bytes
    : NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
}

/** Encodings whose every byte is the code point of the same value. */
const LATIN1 = /^(latin1|iso-?8859-1|iso88591|binary)$/i;
const ASCII = /^(ascii|us-?ascii)$/i;
const NON_ASCII = /[\u0080-\u00ff]/;

/**
 * ISO-8859-1 and ASCII text decoded by Node directly, as a one-byte string the size of the input.
 * iconv-lite decodes them through a UTF-16 buffer twice the input's size into a two-byte string as
 * large again: five times the input at peak, past the REQ-GRM-005 bound (found by WP-113). ASCII
 * input with a byte over 0x7F is left to iconv-lite, so the error reports it as before. Undefined
 * when Node's Buffer is not there or the encoding is another one.
 */
function decodeDirect(bytes: Uint8Array, encoding: string): string | undefined {
  const ascii = ASCII.test(encoding);
  if (NodeBuffer === undefined || !(ascii || LATIN1.test(encoding))) return undefined;
  const buffer = view(bytes) as unknown as { toString(encoding: 'latin1'): string };
  const text = buffer.toString('latin1');
  return ascii && NON_ASCII.test(text) ? undefined : text;
}

/**
 * Decodes bytes. A UTF-8 or UTF-16 byte order mark is stripped and decides the encoding;
 * otherwise the charset is used, and UTF-8 when none is given (REQ-GRM-009). Bytes the charset
 * does not define, a truncated trailing code unit and lone surrogates fail with `PARSE_SYNTAX`
 * instead of becoming replacement characters or being dropped.
 */
export function decode(bytes: Uint8Array, charset?: string | Charset): string {
  const bom = detectBom(bytes);
  const cs = bom ? resolveCharset(bom.bom) : resolveCharset(charset);
  const start = bom?.length ?? 0;
  const body = bytes.subarray(start);
  const unit = codeUnitSize(cs.encoding);
  const whole = body.length - (body.length % unit);
  if (whole !== body.length) {
    throw syntaxError(
      cs,
      `truncated ${unit}-byte code unit at byte ${whole}`,
      whole,
      start + whole,
    );
  }
  const text =
    decodeDirect(body, cs.encoding) ?? iconv.decode(view(body), cs.encoding, { stripBOM: false });
  // The text before the first bad character decoded cleanly, so its encoded length is its bytes.
  const offsetOf = (index: number): number =>
    start + iconv.encode(text.slice(0, index), cs.encoding).length;
  const replacement = text.indexOf('\uFFFD');
  // Outside Unicode a U+FFFD can only come from an undefined byte. The re-encode comparison
  // cannot tell: iconv-lite encodes U+FFFD back to an undefined byte (0xFF in ascii).
  if (replacement !== -1 && !carriesReplacement(cs.encoding)) {
    throw syntaxError(
      cs,
      `undefined byte near character ${replacement}`,
      replacement,
      offsetOf(replacement),
    );
  }
  if (replacement !== -1 && !sameBytes(iconv.encode(text, cs.encoding), body)) {
    throw syntaxError(
      cs,
      `undefined byte sequence near character ${replacement}`,
      replacement,
      offsetOf(replacement),
    );
  }
  if (!text.isWellFormed()) {
    const lone = firstLoneSurrogate(text);
    throw syntaxError(cs, `lone surrogate code point at character ${lone}`, lone, offsetOf(lone));
  }
  return text;
}

/** 0-based UTF-16 index of the first unpaired surrogate; call only on ill-formed text. */
function firstLoneSurrogate(text: string): number {
  const match = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.exec(text);
  return (match as RegExpExecArray).index;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
