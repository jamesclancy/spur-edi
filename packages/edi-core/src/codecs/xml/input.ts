// Streaming byte input for the XML codec: sniffs the encoding from the BOM or the prolog
// (REQ-GRM-009, through WP-103's `detectXmlEncoding`), decodes chunk by chunk, and maps parser
// character positions back to byte offsets and line numbers for issues (REQ-GRM-004).
import iconv from 'iconv-lite';
import { detectBom } from '../../charset/bom.ts';
import { readingCharset } from '../../charset/byte-order.ts';
import { type Charset, resolveCharset } from '../../charset/table.ts';
import { detectXmlEncoding } from '../../charset/xml.ts';

/** Bytes buffered before the encoding is sniffed; `detectXmlEncoding` reads this many. */
const SNIFF_BYTES = 512;

/** A decoding failure, at a byte offset of the input. */
export class InputFailure extends Error {
  readonly offset: number;
  constructor(reason: string, offset: number) {
    super(reason);
    this.offset = offset;
  }
}

interface ChunkDecoder {
  write(bytes: Uint8Array): string;
  end(): string;
}

// The WHATWG TextDecoder is a global in Node 24; edi-core compiles without DOM or Node types.
interface StreamingUtf8Decoder {
  decode(input?: Uint8Array, options?: { stream: boolean }): string;
}
const TextDecoderClass = (
  globalThis as unknown as {
    TextDecoder: new (label: 'utf-8', options: { fatal: boolean }) => StreamingUtf8Decoder;
  }
).TextDecoder;

/** Unicode encodings, the only ones that can carry a real U+FFFD (as in WP-103's `decode`). */
const UNICODE = /^(utf|ucs|cesu|gb-?18030)/i;

function createDecoder(cs: Charset): ChunkDecoder {
  if (cs.encoding === 'utf-8' || cs.encoding === 'utf8') {
    const decoder = new TextDecoderClass('utf-8', { fatal: true });
    return {
      write: (bytes) => decoder.decode(bytes, { stream: true }),
      end: () => decoder.decode(),
    };
  }
  const decoder = iconv.getDecoder(cs.encoding, { stripBOM: false });
  const check = (text: string): string => {
    // Outside Unicode a U+FFFD can only come from a byte the charset does not define.
    if (!UNICODE.test(cs.encoding) && text.includes('\uFFFD')) {
      throw new Error(`byte not defined in ${cs.id}`);
    }
    return text;
  };
  return {
    // iconv-lite's typings ask for a Node Buffer; it reads any Uint8Array.
    write: (bytes) => check(decoder.write(bytes as Parameters<typeof decoder.write>[0])),
    end: () => check(decoder.end() ?? ''),
  };
}

/** How many bytes a stretch of decoded text took in the input encoding. */
function byteCounter(cs: Charset): (text: string, from: number, to: number) => number {
  const encoding = cs.encoding.toLowerCase();
  if (encoding === 'utf-8' || encoding === 'utf8') {
    return (text, from, to) => {
      let bytes = 0;
      for (let i = from; i < to; i++) {
        const code = text.charCodeAt(i);
        if (code < 0x80) bytes += 1;
        else if (code < 0x800) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff) bytes += 2;
        else if (code >= 0xdc00 && code <= 0xdfff) bytes += 2;
        else bytes += 3;
      }
      return bytes;
    };
  }
  if (/^(utf-?16|ucs-?2)/.test(encoding)) return (_text, from, to) => (to - from) * 2;
  return (text, from, to) => iconv.encode(text.slice(from, to), cs.encoding).length;
}

/** A byte offset and 1-based line of a character position. */
export interface InputLocation {
  readonly offset: number;
  readonly line: number;
}

/**
 * Decodes XML bytes as they arrive. Positions handed to `locate` must not go backwards; the text
 * before the last one is released, so memory stays bounded by the chunk size.
 */
export class XmlInput {
  #head: Uint8Array[] = [];
  #headLength = 0;
  #decoder: ChunkDecoder | undefined;
  #count: ((text: string, from: number, to: number) => number) | undefined;
  /** Bytes consumed by the decoder so far, for failure offsets. */
  #fed = 0;
  // Location cursor: decoded text not yet passed, from character `#base` (= byte `#byte`).
  readonly #chunks: string[] = [];
  #index = 0;
  #base = 0;
  #byte = 0;
  #line = 1;
  #afterCr = false;
  /** The charset in use, once sniffed. */
  charset: Charset | undefined;

  /** Takes a chunk of bytes and returns the text it completes (empty while sniffing). */
  push(bytes: Uint8Array): string {
    if (this.#decoder === undefined) {
      this.#head.push(bytes);
      this.#headLength += bytes.length;
      if (this.#headLength < SNIFF_BYTES) return '';
      return this.#start();
    }
    return this.#decode(bytes);
  }

  /** Flushes the input; returns the remaining text. */
  end(): string {
    let text = this.#decoder === undefined ? this.#start() : '';
    try {
      text += this.#decoder?.end() ?? '';
    } catch (error) {
      throw new InputFailure(
        `invalid ${this.charset?.id ?? ''} input: ${reason(error)}`,
        this.#fed,
      );
    }
    return this.#keep(text);
  }

  /** Byte offset and line of character `position` of the decoded text. */
  locate(position: number): InputLocation {
    const count = this.#count as (text: string, from: number, to: number) => number;
    while (this.#base + this.#index < position && this.#chunks.length > 0) {
      const chunk = this.#chunks[0] as string;
      const to = Math.min(chunk.length, position - this.#base);
      this.#byte += count(chunk, this.#index, to);
      for (let i = this.#index; i < to; i++) {
        const code = chunk.charCodeAt(i);
        // XML line ends: LF, CR LF and a lone CR each end one line, as the parser counts them.
        if (code === 0x0a) {
          if (!this.#afterCr) this.#line++;
          this.#afterCr = false;
        } else if (code === 0x0d) {
          this.#line++;
          this.#afterCr = true;
        } else this.#afterCr = false;
      }
      if (to === chunk.length) {
        this.#chunks.shift();
        this.#base += chunk.length;
        this.#index = 0;
      } else this.#index = to;
    }
    return { offset: this.#byte, line: this.#line };
  }

  #start(): string {
    const head = concat(this.#head, this.#headLength);
    this.#head = [];
    const bom = detectBom(head);
    let cs: Charset;
    try {
      // SPEC-Q-210: a prolog naming plain UTF-16 without a BOM is big-endian for the whole input,
      // never iconv-lite's guess from the first bytes (specs/questions/Q-210.md).
      cs = readingCharset(resolveCharset(detectXmlEncoding(head)));
    } catch {
      throw new InputFailure('the declared encoding is not supported', 0);
    }
    this.charset = cs;
    this.#decoder = createDecoder(cs);
    this.#count = byteCounter(cs);
    const skip = bom?.length ?? 0;
    this.#byte = skip;
    this.#fed = skip;
    return this.#decode(head.subarray(skip));
  }

  #decode(bytes: Uint8Array): string {
    let text: string;
    try {
      text = (this.#decoder as ChunkDecoder).write(bytes);
    } catch (error) {
      throw new InputFailure(
        `invalid ${this.charset?.id ?? ''} input: ${reason(error)}`,
        this.#fed,
      );
    }
    this.#fed += bytes.length;
    return this.#keep(text);
  }

  #keep(text: string): string {
    if (text !== '') this.#chunks.push(text);
    return text;
  }
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : 'decoding failed';
}

function concat(parts: readonly Uint8Array[], length: number): Uint8Array {
  if (parts.length === 1) return parts[0] as Uint8Array;
  const out = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
