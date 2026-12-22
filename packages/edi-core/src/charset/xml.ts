import iconv from 'iconv-lite';
import { detectBom } from './bom.ts';

const PROLOG = /^<\?xml\s[^>]*?\bencoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9._-]*)\1/;
/** The prolog sits at the very start; reading this many bytes always covers it. */
const PROLOG_WINDOW = 512;

/**
 * The encoding an XML document declares: a byte order mark, else the prolog `encoding`
 * pseudo-attribute, else UTF-8 (REQ-GRM-009). UTF-16 without a BOM is recognised from the
 * `<?` byte pattern so its prolog can be read.
 */
export function detectXmlEncoding(bytes: Uint8Array): string {
  const bom = detectBom(bytes);
  if (bom) return bom.bom.toUpperCase();
  const head = bytes.subarray(0, PROLOG_WINDOW);
  let decoding = 'latin1';
  let fallback = 'UTF-8';
  if (head[0] === 0x3c && head[1] === 0x00 && head[2] === 0x3f && head[3] === 0x00) {
    decoding = fallback = 'utf-16le';
  } else if (head[0] === 0x00 && head[1] === 0x3c && head[2] === 0x00 && head[3] === 0x3f) {
    decoding = fallback = 'utf-16be';
  }
  const match = PROLOG.exec(iconv.decode(head, decoding));
  return match?.[2]?.toUpperCase() ?? fallback.toUpperCase();
}
