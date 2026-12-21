// Byte offsets of positions in the decoded text (REQ-GRM-004), counted forward only, so finding
// every record's offset costs one pass over the input.
import iconv from 'iconv-lite';

type Width = (text: string, from: number, to: number) => number;

/** UTF-8 bytes of `text[from, to)`: a surrogate pair is 4 bytes, counted at its high half. */
const utf8: Width = (text, from, to) => {
  let n = 0;
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) n += 4;
    else if (c >= 0xdc00 && c <= 0xdfff) n += 0;
    else n += 3;
  }
  return n;
};

const perUnit =
  (size: number): Width =>
  (_text, from, to) =>
    (to - from) * size;

/** UTF-32: 4 bytes per code point; the low half of a surrogate pair adds nothing. */
const utf32: Width = (text, from, to) => {
  let n = 0;
  for (let i = from; i < to; i++) {
    const c = text.charCodeAt(i);
    if (c < 0xdc00 || c > 0xdfff) n += 4;
  }
  return n;
};

function widthOf(encoding: string): Width {
  const e = encoding.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (e === 'utf8') return utf8;
  if (e.startsWith('utf16') || e.startsWith('ucs2')) return perUnit(2);
  if (e.startsWith('utf32') || e.startsWith('ucs4')) return utf32;
  if (/^(ascii|iso8859|latin|windows12|cp12)/.test(e)) return perUnit(1);
  // Any other iconv-lite encoding: measure by encoding the slice.
  return (text, from, to) => iconv.encode(text.slice(from, to), encoding).length;
}

/** Turns increasing indexes into the decoded text into byte offsets in the source. */
export class ByteCounter {
  readonly #text: string;
  readonly #width: Width;
  #index = 0;
  #offset: number;

  /** `start` is the byte length of anything before the text, such as a byte order mark. */
  constructor(text: string, encoding: string, start: number) {
    this.#text = text;
    this.#width = widthOf(encoding);
    this.#offset = start;
  }

  /** Byte offset of `index`; indexes must not decrease between calls. */
  at(index: number): number {
    if (index > this.#index) {
      this.#offset += this.#width(this.#text, this.#index, index);
      this.#index = index;
    }
    return this.#offset;
  }
}
