// The WHATWG encoding classes are globals in Node 24 and browsers, but edi-core compiles against
// plain ES2024 with no DOM or Node types, so they are typed here by the few members used.
interface Utf8Decoder {
  decode(input: Uint8Array): string;
}
interface Utf8Encoder {
  encode(input: string): Uint8Array;
}
interface EncodingGlobals {
  TextDecoder: new (label: 'utf-8', options: { fatal: boolean }) => Utf8Decoder;
  TextEncoder: new () => Utf8Encoder;
}

const globals = globalThis as unknown as EncodingGlobals;

/** A UTF-8 decoder that throws on malformed input instead of substituting U+FFFD. */
export const strictUtf8Decoder: Utf8Decoder = new globals.TextDecoder('utf-8', { fatal: true });

export const utf8Encoder: Utf8Encoder = new globals.TextEncoder();
