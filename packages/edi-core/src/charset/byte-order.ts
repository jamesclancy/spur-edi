// The byte order the readers use for UTF-16 input (REQ-GRM-009, RFC 2781 section 4.3).
import type { BomMatch } from './bom.ts';
import { type Charset, resolveCharset } from './table.ts';

/** True for iconv-lite's plain `utf-16`, which guesses the byte order from the bytes. */
const isPlainUtf16 = (encoding: string): boolean =>
  encoding.toLowerCase().replace(/[^a-z0-9]/g, '') === 'utf16';

/**
 * The charset a reader decodes its whole input in. A byte order mark decides the encoding. Plain
 * UTF-16 without one is big-endian (RFC 2781 section 4.3): one order for the whole input, never a
 * guess from the bytes, so a chunk or a line can never be read in another order. `UTF-16LE`,
 * `UTF-16BE` and every other charset are returned unchanged.
 * SPEC-Q-210: decided 2026-12-23, big-endian in every reader (specs/questions/Q-210.md).
 */
export function readingCharset(charset: Charset, bom?: BomMatch): Charset {
  if (bom !== undefined) return resolveCharset(bom.bom);
  return isPlainUtf16(charset.encoding) ? { ...charset, encoding: 'utf-16be' } : charset;
}
