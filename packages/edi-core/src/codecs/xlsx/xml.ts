// XML helpers for the SpreadsheetML parts (ECMA-376 Part 1): a chunked `saxes` pass that matches
// elements by local name (transitional and strict namespaces read alike), and the `_xHHHH_`
// escapes of string values (ST_Xstring), which carry characters XML text cannot hold.
import { SpurError } from '@spur/domain';
import { SaxesParser, type SaxesTag } from 'saxes';
import { MAX_XML_DEPTH } from '../xml/tokenizer.ts';

/**
 * Bytes decoded and parsed per step: the rows one step completes are all a reader buffers, so a
 * caller can stop early (the node limit) after a bounded amount of work.
 */
const CHUNK = 1 << 16;

export interface XmlHandlers {
  open?(name: string, tag: SaxesTag): void;
  close?(name: string): void;
  text?(text: string): void;
}

/** The local part of a qualified name. */
export const localName = (name: string): string => name.slice(name.indexOf(':') + 1);

/** An unprefixed attribute, or with `prefixed`, the attribute `<any prefix>:<local>`. */
export function attr(tag: SaxesTag, local: string, prefixed = false): string | undefined {
  for (const [key, value] of Object.entries(tag.attributes)) {
    const colon = key.indexOf(':');
    if (prefixed ? colon > 0 && key.slice(colon + 1) === local : key === local) {
      return typeof value === 'string' ? value : value.value;
    }
  }
  return undefined;
}

/** `label` names the part by its role; part names come from the file and are never echoed. */
function refuse(label: string, reason: string): SpurError {
  return new SpurError('PARSE_SYNTAX', `The ${label} ${reason}`);
}

// TextDecoder is a global in Node 24, typed here by the members used (as in json/utf8.ts).
interface StreamDecoder {
  decode(input: Uint8Array, options: { stream: boolean }): string;
}
type DecoderClass = new (label: string, options: { fatal: boolean }) => StreamDecoder;
const Decoder = (globalThis as unknown as { TextDecoder: DecoderClass }).TextDecoder;

function decoderFor(bytes: Uint8Array): StreamDecoder {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new Decoder('utf-16le', { fatal: true });
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new Decoder('utf-16be', { fatal: true });
  return new Decoder('utf-8', { fatal: true });
}

/**
 * Parses `bytes` as XML, yielding after each chunk. A part that is not well-formed, holds a DTD or
 * is not valid UTF-8 or UTF-16 is `PARSE_SYNTAX`; the message gives the position, never content.
 */
export function* parseXml(
  label: string,
  bytes: Uint8Array,
  handlers: XmlHandlers,
): Generator<void> {
  const parser = new SaxesParser();
  let failure: SpurError | undefined;
  parser.on('error', (error) => {
    const at = /^(\d+:\d+)/.exec(error.message)?.[1];
    failure ??= refuse(label, `is not well-formed XML${at === undefined ? '' : ` at ${at}`}`);
  });
  // A DTD could declare entities; workbook parts never have one.
  parser.on('doctype', () => {
    failure ??= refuse(label, 'has a document type declaration');
  });
  let depth = 0;
  parser.on('opentag', (tag) => {
    // As the xml codec: deeper nesting than a tree may have is refused (REQ-GRM-004).
    if (++depth > MAX_XML_DEPTH)
      failure ??= refuse(label, `nests deeper than ${MAX_XML_DEPTH} elements`);
    if (failure === undefined) handlers.open?.(localName(tag.name), tag);
  });
  parser.on('closetag', (tag) => {
    depth--;
    if (failure === undefined) handlers.close?.(localName(tag.name));
  });
  parser.on('text', (text) => {
    if (failure === undefined) handlers.text?.(text);
  });
  parser.on('cdata', (text) => {
    if (failure === undefined) handlers.text?.(text);
  });
  const decoder = decoderFor(bytes);
  for (let at = 0; at < bytes.length || at === 0; at += CHUNK) {
    const end = Math.min(at + CHUNK, bytes.length);
    let text: string;
    try {
      text = decoder.decode(bytes.subarray(at, end), { stream: end < bytes.length });
    } catch {
      throw refuse(label, 'is not valid UTF-8 or UTF-16 text');
    }
    parser.write(text);
    if (failure !== undefined) throw failure;
    yield;
    if (end >= bytes.length) break;
  }
  parser.close();
  if (failure !== undefined) throw failure;
}

/** Parses a whole part. */
export function parseXmlPart(label: string, bytes: Uint8Array, handlers: XmlHandlers): void {
  for (const _ of parseXml(label, bytes, handlers));
}

/** Decodes `_xHHHH_` escapes in a string value. */
export const decodeXstring = (text: string): string =>
  text.includes('_x')
    ? text.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
    : text;

/**
 * Characters XML 1.0 text cannot hold, CR (which parsers turn into LF), and a `_` that starts an
 * escape-shaped sequence.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const NEEDS_ESCAPE = /_(?=x[0-9A-Fa-f]{4}_)|[\x00-\x08\x0B-\x1F\uFFFE\uFFFF]/g;

/** Escapes a string value for element text or a double-quoted attribute. */
export function encodeXstring(text: string): string {
  return text
    .replace(NEEDS_ESCAPE, (ch) =>
      ch === '_' ? '_x005F_' : `_x${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}_`,
    )
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** True when `text` holds a UTF-16 surrogate without its pair, which UTF-8 cannot encode. */
export const hasLoneSurrogate = (text: string): boolean => !text.isWellFormed();
