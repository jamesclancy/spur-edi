// Payload viewer decoding (WP-842, REQ-WEB-017): picks a charset for a possibly truncated byte
// prefix and decodes it to text, or reports it as binary. Pure: no DOM, no network.
//
// The charset rules follow edi-core's charset table (packages/edi-core/src/charset): a BOM, the
// EDIFACT syntax identifier in UNB, the XML declaration, else UTF-8. edi-core itself is not
// imported here because its charset module pulls iconv-lite into the browser bundle; the browser's
// own TextDecoder covers every label below.

/** EDIFACT syntax identifiers (data element 0001) to WHATWG encoding labels, as in edi-core. */
const EDIFACT_LABELS: Readonly<Record<string, string>> = {
  UNOA: 'us-ascii',
  UNOB: 'us-ascii',
  UNOC: 'iso-8859-1',
  UNOD: 'iso-8859-2',
  UNOE: 'iso-8859-5',
  UNOF: 'iso-8859-7',
  UNOG: 'iso-8859-3',
  UNOH: 'iso-8859-4',
  UNOI: 'iso-8859-6',
  UNOJ: 'iso-8859-8',
  UNOK: 'iso-8859-9',
  UNOW: 'utf-8',
};

/** How far into the payload the binary and charset sniffers look. */
const SNIFF_BYTES = 8 * 1024;
const XML_PROLOG = /^<\?xml\s[^>]*?\bencoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9._-]*)\1/;

/**
 * Byte n is code point n, as edi-core reads ISO-8859-1. TextDecoder would read the label as
 * windows-1252 and show bytes 0x80 to 0x9F as other characters (WHATWG Encoding).
 */
function latin1(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return text;
}

/** Single-byte charsets edi-core reads byte for code point (ASCII as its 7-bit subset). */
const BYTE_FOR_CODE_POINT = new Set(['iso-8859-1', 'us-ascii', 'latin1']);

export type Decoded =
  | { readonly binary: true }
  | { readonly binary: false; readonly text: string; readonly charset: string };

function bomLabel(bytes: Uint8Array): string | undefined {
  const [b0, b1, b2] = bytes;
  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) return 'utf-8';
  if (b0 === 0xfe && b1 === 0xff) return 'utf-16be';
  if (b0 === 0xff && b1 === 0xfe) return 'utf-16le';
  return undefined;
}

/** True for a zip container (xlsx) or NUL bytes near the start; UTF-16 with a BOM is text. */
export function isBinary(bytes: Uint8Array): boolean {
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return true;
  const bom = bomLabel(bytes);
  if (bom === 'utf-16le' || bom === 'utf-16be') return false;
  return bytes.subarray(0, SNIFF_BYTES).includes(0);
}

function supported(label: string): boolean {
  try {
    new TextDecoder(label);
    return true;
  } catch {
    return false;
  }
}

/** The syntax identifier after `UNB`, honouring the element and component separators of UNA. */
function edifactLabel(head: string): string | undefined {
  const start = head.trimStart();
  let element = '+';
  let component = ':';
  let rest = start;
  if (start.startsWith('UNA') && start.length >= 9) {
    component = start.charAt(3);
    element = start.charAt(4);
    rest = start.slice(9).trimStart();
  }
  if (!rest.startsWith(`UNB${element}`)) return undefined;
  const id = rest.slice(4, 8).toUpperCase();
  const next = rest.charAt(8);
  if (next !== component && next !== element) return undefined;
  return EDIFACT_LABELS[id];
}

/** The WHATWG label to decode with; `undefined` means UTF-8 with a latin1 fallback. */
export function pickCharset(bytes: Uint8Array): string | undefined {
  const bom = bomLabel(bytes);
  if (bom) return bom;
  // latin1 maps every byte to one character, so the ASCII markers below are found in any charset.
  const head = new TextDecoder('iso-8859-1').decode(bytes.subarray(0, 1024));
  const edifact = edifactLabel(head);
  if (edifact) return edifact;
  const xml = XML_PROLOG.exec(head)?.[2];
  if (xml && supported(xml)) return xml.toLowerCase();
  return undefined;
}

/**
 * Decodes `bytes`. When `truncated` is set the buffer ends mid-file, so the decoder runs in
 * streaming mode and holds back a multi-byte character cut at the end instead of showing U+FFFD.
 * A byte order mark is never part of the text.
 */
export function decodePayload(bytes: Uint8Array, truncated: boolean): Decoded {
  if (isBinary(bytes)) return { binary: true };
  const options = { stream: truncated };
  const label = pickCharset(bytes);
  if (label && BYTE_FOR_CODE_POINT.has(label)) {
    return { binary: false, text: latin1(bytes), charset: label };
  }
  if (label) {
    return { binary: false, text: new TextDecoder(label).decode(bytes, options), charset: label };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, options);
    return { binary: false, text, charset: 'utf-8' };
  } catch {
    return { binary: false, text: latin1(bytes), charset: 'iso-8859-1' };
  }
}
