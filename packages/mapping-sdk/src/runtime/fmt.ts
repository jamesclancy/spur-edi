import { Decimal, MAX_NUMERIC_DIGITS } from '@spur/edi-core';
import {
  FORMAT_LANGUAGE,
  FORMAT_TOKEN_WIDTH,
  type FormatStep,
  type FormatToken,
  formatProblem,
  type ParsedFormat,
  parseFormat,
} from '@spur/grammar';
import type { MapContext } from '../../index.js';
import { mappingError, parseDecimalText } from './values.ts';

// `ctx.fmt` (section 10), as decided in Q-231. Date formats are the grammar format language of
// packages/grammar/src/format.ts (the same parser the loader uses) plus the keyword `ISO`.
// Messages name the helper and the format, never the value: values are payload content.

/** The keyword for ISO 8601 extended form: `CCYY-MM-DD` or `CCYY-MM-DDTHH:mm[:SS]`, no zone. */
const ISO = 'ISO';
const ISO_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const DIGITS = /^\d+$/;
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Digit text read for each token. */
type Parts = Partial<Record<FormatToken, string>>;

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/**
 * The four-digit year: `CCYY`, or `YY` in the 2000s. The format language has no century rule for
 * `YY`; Q-240 decides it.
 */
// SPEC-Q-240 (decided): YY is a year in 2000 to 2099.
const fullYear = (parts: Parts): string | undefined =>
  parts.CCYY ?? (parts.YY === undefined ? undefined : `20${parts.YY}`);

/** True when every token read is in range, with the day checked against month and year. */
function valid(parts: Parts): boolean {
  const n = (t: FormatToken) => (parts[t] === undefined ? undefined : Number(parts[t]));
  const month = n('MM');
  const day = n('DD');
  const year = fullYear(parts);
  if (month !== undefined && (month < 1 || month > 12)) return false;
  if (day !== undefined) {
    let max = month === undefined ? 31 : (DAYS[month - 1] as number);
    if (month === 2 && year !== undefined) max = isLeap(Number(year)) ? 29 : 28;
    if (day < 1 || day > max) return false;
  }
  const hour = n('HH');
  if (hour !== undefined && hour > 23) return false;
  for (const t of ['mm', 'SS'] as const) {
    const v = n(t);
    if (v !== undefined && v > 59) return false;
  }
  return true;
}

function stepsOf(format: unknown, what: 'from' | 'to'): readonly FormatStep[] {
  if (typeof format !== 'string') throw mappingError(`fmt.date ${what} must be a string`);
  if (formatProblem(format) !== undefined) {
    throw mappingError(
      `fmt.date ${what} format ${JSON.stringify(format)} is not ${ISO} or a format in the language (${FORMAT_LANGUAGE})`,
    );
  }
  return (parseFormat(format) as ParsedFormat).steps;
}

/**
 * Reads `value` against the steps: tokens are fixed-width digits, literals match exactly, an
 * optional part is tried present first. Formats are at most 64 characters with at most four
 * optional parts (the loader's limits), so the backtracking stays small.
 */
function readSteps(value: string, steps: readonly FormatStep[]): Parts | null {
  const go = (i: number, pos: number, parts: Parts): Parts | null => {
    const step = steps[i];
    if (step === undefined) return pos === value.length && valid(parts) ? parts : null;
    if (step.op === 'optional') return go(i + 1, pos, parts) ?? go(step.skip, pos, parts);
    if (step.op === 'literal') {
      return value.startsWith(step.text, pos) ? go(i + 1, pos + step.text.length, parts) : null;
    }
    const text = value.slice(pos, pos + FORMAT_TOKEN_WIDTH[step.token]);
    if (text.length !== FORMAT_TOKEN_WIDTH[step.token] || !DIGITS.test(text)) return null;
    return go(i + 1, pos + text.length, { ...parts, [step.token]: text });
  };
  return go(0, 0, {});
}

function readIso(value: string): Parts | null {
  const m = ISO_TEXT.exec(value);
  if (m === null) return null;
  const parts: Parts = { CCYY: m[1], MM: m[2], DD: m[3] };
  if (m[4] !== undefined) {
    parts.HH = m[4];
    parts.mm = m[5];
  }
  if (m[6] !== undefined) parts.SS = m[6];
  return valid(parts) ? parts : null;
}

/** The text a token writes: `CCYY` and `YY` stand in for each other; others must have been read. */
function tokenText(parts: Parts, token: FormatToken): string | undefined {
  if (token === 'CCYY') return fullYear(parts);
  if (token === 'YY') return parts.YY ?? parts.CCYY?.slice(2);
  return parts[token];
}

/** True when every token of the part `[from, to)` outside nested optional parts has text. */
function partWritable(steps: readonly FormatStep[], from: number, to: number, parts: Parts) {
  for (let j = from; j < to; ) {
    const step = steps[j] as FormatStep;
    if (step.op === 'optional') {
      j = step.skip;
      continue;
    }
    if (step.op === 'token' && tokenText(parts, step.token) === undefined) return false;
    j++;
  }
  return true;
}

function writeSteps(steps: readonly FormatStep[], parts: Parts, to: string): string {
  let out = '';
  for (let i = 0; i < steps.length; ) {
    const step = steps[i] as FormatStep;
    if (step.op === 'optional') {
      // An optional part is written whole when the value has its tokens, else left out.
      i = partWritable(steps, i + 1, step.skip, parts) ? i + 1 : step.skip;
      continue;
    }
    if (step.op === 'literal') {
      out += step.text;
    } else {
      const text = tokenText(parts, step.token);
      if (text === undefined) {
        throw mappingError(
          `fmt.date: the value has no ${step.token} for format ${JSON.stringify(to)}`,
        );
      }
      out += text;
    }
    i++;
  }
  return out;
}

function writeIso(parts: Parts): string {
  const year = fullYear(parts);
  if (year === undefined || parts.MM === undefined || parts.DD === undefined) {
    throw mappingError(`fmt.date: ${ISO} needs a value with a year, month and day`);
  }
  let out = `${year}-${parts.MM}-${parts.DD}`;
  if (parts.HH !== undefined) {
    out += `T${parts.HH}:${parts.mm ?? '00'}`;
    if (parts.SS !== undefined) out += `:${parts.SS}`;
  }
  return out;
}

/** `ctx.fmt.date`: `null` in gives `null` out; a value that does not match `from` is an error. */
function date(v: string | null, from: string, to: string): string | null {
  const fromSteps = from === ISO ? undefined : stepsOf(from, 'from');
  const toSteps = to === ISO ? undefined : stepsOf(to, 'to');
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw mappingError('fmt.date value must be a string or null');
  const parts = fromSteps === undefined ? readIso(v) : readSteps(v, fromSteps);
  if (parts === null) {
    throw mappingError(`fmt.date: the value is not a valid date in format ${JSON.stringify(from)}`);
  }
  return toSteps === undefined ? writeIso(parts) : writeSteps(toSteps, parts, to);
}

/** `ctx.fmt.decimal`: rounds half up to exactly `places` decimals, with decimal.js. */
function decimal(v: string | null, places: number): string | null {
  if (!Number.isInteger(places) || places < 0 || places > MAX_NUMERIC_DIGITS) {
    throw mappingError(`fmt.decimal places must be an integer from 0 to ${MAX_NUMERIC_DIGITS}`);
  }
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') throw mappingError('fmt.decimal value must be a string or null');
  let d: Decimal;
  try {
    d = parseDecimalText(v, 'fmt.decimal', 'value');
  } catch {
    throw mappingError('fmt.decimal value is not a decimal number');
  }
  const rounded = d.toDecimalPlaces(places, Decimal.ROUND_HALF_UP);
  // Negative zero prints as 0.
  return (rounded.isZero() ? rounded.abs() : rounded).toFixed(places);
}

/** `ctx.fmt.pad`: pads to `len` with `ch` (default a space) on `side` (default left). */
function pad(v: string, len: number, ch = ' ', side: 'left' | 'right' = 'left'): string {
  if (typeof v !== 'string') throw mappingError('fmt.pad value must be a string');
  if (!Number.isInteger(len) || len < 0) {
    throw mappingError('fmt.pad length must be a non-negative integer');
  }
  if (typeof ch !== 'string' || ch.length !== 1) {
    throw mappingError('fmt.pad character must be a string of one character');
  }
  if (side !== 'left' && side !== 'right') {
    throw mappingError("fmt.pad side must be 'left' or 'right'");
  }
  // A value already `len` or longer is returned as it is, never truncated (Q-231).
  return side === 'left' ? v.padStart(len, ch) : v.padEnd(len, ch);
}

/** The `ctx.fmt` helpers; they use no host service. */
export const fmt: MapContext['fmt'] = Object.freeze({ date, decimal, pad });
