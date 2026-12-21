// Deterministic JSON output: members in the order given, numbers as their exact text, strings
// escaped by `JSON.stringify` (lone surrogates as `\u` escapes), UTF-8 without a BOM.
import { utf8Encoder as encoder } from './utf8.ts';

/** An output value. `raw` is written verbatim: a JSON number, `true`, `false` or `null`. */
export type OutValue =
  | { readonly raw: string }
  | string
  | readonly OutValue[]
  | { readonly members: ReadonlyArray<readonly [string, OutValue]> };

export interface JsonWriteOptions {
  /**
   * Indentation: `false` or absent writes compact JSON (the canonical form), `true` indents by
   * two spaces, a number by that many spaces (at most 10, as `JSON.stringify`).
   */
  readonly pretty?: boolean | number;
}

function indentOf(pretty: boolean | number | undefined): string {
  if (pretty === undefined || pretty === false) return '';
  if (pretty === true) return '  ';
  return ' '.repeat(Math.max(0, Math.min(10, Math.trunc(pretty))));
}

/** Serializes `value`, compact or indented, and encodes it as UTF-8. */
export function encodeJson(value: OutValue, options: JsonWriteOptions = {}): Uint8Array {
  const indent = indentOf(options.pretty);
  const parts: string[] = [];
  const write = (v: OutValue, pad: string): void => {
    if (typeof v === 'string') {
      parts.push(JSON.stringify(v));
      return;
    }
    if ('raw' in v) {
      parts.push(v.raw);
      return;
    }
    const isArray = Array.isArray(v);
    const entries: ReadonlyArray<readonly [string | undefined, OutValue]> = isArray
      ? (v as readonly OutValue[]).map((item) => [undefined, item] as const)
      : (v as { members: ReadonlyArray<readonly [string, OutValue]> }).members;
    const [open, close] = isArray ? ['[', ']'] : ['{', '}'];
    if (entries.length === 0) {
      parts.push(open + close);
      return;
    }
    const inner = pad + indent;
    const newline = indent === '' ? '' : `\n${inner}`;
    parts.push(open);
    entries.forEach(([key, item], i) => {
      if (i > 0) parts.push(',');
      parts.push(newline);
      if (key !== undefined) parts.push(JSON.stringify(key), indent === '' ? ':' : ': ');
      write(item, inner);
    });
    parts.push(indent === '' ? '' : `\n${pad}`, close);
  };
  write(value, '');
  return encoder.encode(parts.join(''));
}
