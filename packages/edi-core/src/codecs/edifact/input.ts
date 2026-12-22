// Decoding EDIFACT input (REQ-GRM-009): the charset comes from the UNB syntax identifier (data
// element 0001) through the WP-103 charset table, or from the grammar for a bare message. Byte
// offsets are kept exact for every supported encoding, so documents can point at byte ranges.
import { SpurError } from '@spur/domain';
import iconv from 'iconv-lite';
import { CHARSET_TABLE, type Charset, decode, resolveCharset } from '../../charset/index.ts';
import type { CodecGrammar } from '../../codec.ts';
import type { Issue } from '../../issues/index.ts';
import { EDIFACT_DEFAULT_SEPARATORS, parseUna } from './syntax.ts';

export interface DecodedInput {
  readonly text: string;
  /** Bytes before `text` starts (a UTF-8 byte order mark). */
  readonly base: number;
  /** True when the input starts with UNA or UNB; false for a bare message. */
  readonly interchange: boolean;
  /** The charset decoded with. */
  readonly charset: Charset;
  /** The charset id when it came from the UNB syntax identifier and decoding succeeded. */
  readonly syntaxId?: string;
  /** Maps character indexes of `text` to byte offsets; one per pass, called in order. */
  readonly counter: () => ByteCounter;
}

export type ByteCounter = (index: number) => number;

const WIDE = 'utf-32be';

/** Leading characters inspected to find UNA, UNB and the syntax identifier. */
const PREFIX = 64;

/** True for encodings where one character is always one byte. */
function singleByte(encoding: string): boolean {
  return /^(ascii|latin1|iso-8859-\d+)$/i.test(encoding);
}

/** The syntax identifier of a leading UNB, read without knowing the charset (ASCII only). */
export function sniffSyntaxId(prefix: string): { interchange: boolean; id?: string } {
  let text = prefix.replace(/^[\r\n]+/, '');
  let seps = EDIFACT_DEFAULT_SEPARATORS;
  if (text.startsWith('UNA')) {
    seps = parseUna(text.slice(3, 9)) ?? seps;
    text = text.slice(9).replace(/^[\r\n]+/, '');
    if (!text.startsWith('UNB')) return { interchange: true };
  } else if (!text.startsWith('UNB')) {
    return { interchange: false };
  }
  if (text[3] !== seps.element) return { interchange: true };
  const end = [seps.component, seps.element, seps.segment]
    .map((c) => text.indexOf(c, 4))
    .filter((i) => i !== -1);
  return { interchange: true, id: text.slice(4, Math.min(text.length, ...end)) };
}

/** The charset a syntax identifier names, or undefined when the table has no usable entry. */
export function syntaxCharset(id: string | undefined): Charset | undefined {
  if (id === undefined || !Object.hasOwn(CHARSET_TABLE, id) || !id.startsWith('UNO')) {
    return undefined;
  }
  try {
    return resolveCharset(id);
  } catch {
    return undefined;
  }
}

/**
 * Decodes `input`. A UTF-8 byte order mark is skipped; input starting with three zero bytes is
 * UCS-4 (UNOY). Bytes the charset does not define are `PARSE_SYNTAX`, and the input is then read
 * as ISO-8859-1 so parsing can go on with exact offsets.
 */
export function decodeInput(
  input: Uint8Array,
  grammar: CodecGrammar,
  issues: Issue[],
): DecodedInput {
  const wide = input.length >= 4 && input[0] === 0 && input[1] === 0 && input[2] === 0;
  const base = !wide && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf ? 3 : 0;
  const body = input.subarray(base);
  const prefix = wide
    ? iconv.decode(body.subarray(0, Math.min(PREFIX * 4, body.length & ~3)), WIDE)
    : latin1(body.subarray(0, PREFIX));
  const sniff = sniffSyntaxId(prefix);
  const fromUnb = wide
    ? { id: 'UNOY', encoding: WIDE }
    : sniff.interchange
      ? syntaxCharset(sniff.id)
      : undefined;
  let charset = fromUnb ?? resolveCharset(grammar.grammar.syntax?.charset);
  let syntaxId = fromUnb?.id;
  let text: string;
  try {
    text = decode(body, charset);
  } catch (error) {
    if (!(error instanceof SpurError)) throw error;
    // REQ-GRM-004: the issue says where the bad bytes start (WP-112).
    const offset = (error.details as { offset?: unknown } | undefined)?.offset;
    issues.push({
      code: 'PARSE_SYNTAX',
      severity: 'error',
      message: `${error.message}; the input is read as ISO-8859-1`,
      ...(typeof offset === 'number' ? { offset: base + offset } : {}),
    });
    charset = { id: 'ISO-8859-1', encoding: 'latin1' };
    syntaxId = undefined;
    text = latin1(body);
  }
  const used = charset;
  return {
    text,
    base,
    interchange: sniff.interchange || wide,
    charset: used,
    ...(syntaxId === undefined ? {} : { syntaxId }),
    counter: () => counter(text, base, used),
  };
}

function counter(text: string, base: number, charset: Charset): ByteCounter {
  if (singleByte(charset.encoding)) return (index) => base + index;
  let lastIndex = 0;
  let lastByte = base;
  const length = byteLength(charset.encoding);
  return (index) => {
    lastByte += length(text.slice(lastIndex, index));
    lastIndex = index;
    return lastByte;
  };
}

function byteLength(encoding: string): (chunk: string) => number {
  if (encoding === WIDE) {
    return (chunk) => {
      let n = 0;
      for (const _ of chunk) n += 4;
      return n;
    };
  }
  if (/^utf-?8$/i.test(encoding)) return utf8Length;
  return (chunk) => iconv.encode(chunk, encoding).length;
}

/** ISO-8859-1 text of `bytes`: every byte is the code point of the same value. */
function latin1(bytes: Uint8Array): string {
  return iconv.decode(bytes, 'latin1');
}

function utf8Length(chunk: string): number {
  let n = 0;
  for (const c of chunk) {
    const cp = c.codePointAt(0) as number;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}
