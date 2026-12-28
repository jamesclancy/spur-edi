// Cell values to tree strings (Q-743 point 3, Q-939): text as is, numbers as their shortest
// decimal string with `.`, date-formatted numbers as ISO 8601, booleans `true`/`false`, formulas as
// their cached value (never evaluated), empty cells absent.
import { Decimal } from '../../decimal/number.ts';

/** Highest serial Excel shows as a date: 9999-12-31. */
const MAX_DATE_SERIAL = 2_958_465;
const DAY_MS = 86_400_000;
const DECIMAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** The shortest decimal string of a finite number, in plain notation; `-0` is `0`. */
export function shortestDecimal(n: number): string {
  return n === 0 ? '0' : new Decimal(String(n)).toFixed();
}

/** Reads a numeric cell value; undefined when it is not a finite decimal number. */
export function readNumber(text: string): number | undefined {
  if (!DECIMAL_TEXT.test(text.trim())) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Q-939 point 3: built-in date and time formats are ids 14 to 22 and 45 to 47; a custom code
 * is a date when its first section, without quoted text, escapes, fill and padding characters and
 * bracketed parts, holds `d`, `m`, `y`, `h` or `s`.
 */
export function isDateFormat(id: number, code?: string): boolean {
  if (code === undefined) return (id >= 14 && id <= 22) || (id >= 45 && id <= 47);
  const first = code.split(';')[0] ?? '';
  const plain = first
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '')
    .replace(/\[[^\]]*\]/g, '');
  return /[dmyhs]/i.test(plain);
}

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * Q-939 point 2: a date serial as `YYYY-MM-DD`, with `THH:MM:SS` when it is not a whole day
 * (rounded to the second); undefined outside 0 to 9999-12-31. In the 1900 system, serials 1 to 59
 * count from 1899-12-31 (Excel's day 60 is the 29 February 1900 that never was).
 */
export function serialToIso(serial: number, date1904: boolean): string | undefined {
  if (serial < 0 || serial >= MAX_DATE_SERIAL + 1) return undefined;
  let days = Math.floor(serial);
  let seconds = Math.round((serial - days) * 86_400);
  if (seconds === 86_400) {
    days += 1;
    seconds = 0;
  }
  const epoch = date1904
    ? Date.UTC(1904, 0, 1)
    : days >= 1 && days < 60
      ? Date.UTC(1899, 11, 31)
      : Date.UTC(1899, 11, 30);
  const date = new Date(epoch + days * DAY_MS).toISOString().slice(0, 10);
  if (seconds === 0) return date;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${date}T${pad(h)}:${pad(m)}:${pad(seconds % 60)}`;
}

/** A date serial of the 1900 system for an ISO date or date-time (UTC, no zone). */
export function isoToSerial(iso: string): number {
  const ms = Date.parse(iso.length === 10 ? `${iso}T00:00:00Z` : `${iso}Z`);
  if (Number.isNaN(ms)) throw new RangeError('not an ISO 8601 date');
  return (ms - Date.UTC(1899, 11, 30)) / DAY_MS;
}

/** Q-939 point 2: an ISO cell (`t="d"`) keeps its text; a midnight time is dropped. */
export function isoCell(text: string): string {
  const midnight = /^(\d{4}-\d{2}-\d{2})T00:00(?::00(?:\.0+)?)?Z?$/.exec(text);
  return midnight?.[1] ?? text;
}

/**
 * SPEC-Q-939 (review round 3): the bytes `text` costs as a JSON string value in UTF-8, which is
 * how the engine stores a tree. Printable ASCII is 1; `"`, `\`, the short escapes (`\b`, `\t`,
 * `\n`, `\f`, `\r`) and U+0080 to U+07FF are 2; the rest of the BMP is 3; a surrogate pair is 4;
 * other control characters and lone surrogates, written as `\uXXXX`, are 6.
 */
export function jsonUtf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20) bytes += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
    else if (c === 0x22 || c === 0x5c) bytes += 2;
    else if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 6;
    } else if (c >= 0xdc00 && c <= 0xdfff) bytes += 6;
    else bytes += 3;
  }
  return bytes;
}
