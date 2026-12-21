import { SpurError } from '@spur/domain';
import { Decimal as DecimalJs } from 'decimal.js';
import type {
  DecimalMark,
  EdiDecimal,
  EdiInteger,
  EdiNumeric,
  EdiNumericType,
  NumericFieldSpec,
} from './types.ts';

/**
 * `Decimal` configured for EDI values: enough precision that arithmetic on field values never
 * rounds, and plain notation (no exponent) in `toString`.
 */
export const Decimal = DecimalJs.clone({
  precision: 1000,
  rounding: DecimalJs.ROUND_HALF_UP,
  toExpNeg: -9e15,
  toExpPos: 9e15,
});
export type Decimal = InstanceType<typeof Decimal>;

/**
 * Most digits (integer and fraction together, sign and mark not counted) an `N` or `R` value may
 * have when read or written. It sits well below `Decimal`'s precision, so every value that passes
 * is held exactly, and it bounds the work before any digit string is built: a value past it is
 * `FIELD_INVALID`, never rounded or truncated. A grammar `decimals` or `min` above it is
 * `GRAMMAR_INVALID`. Real EDI numeric fields are far shorter. The spec sets no ceiling; 512 is the
 * conservative reading recorded in specs/questions/Q-155.md.
 */
// SPEC-Q-155
export const MAX_NUMERIC_DIGITS = 512;

const N_TEXT = /^([+-]?)(\d+)$/;

function invalid(type: EdiNumericType, reason: string, details: Record<string, unknown> = {}) {
  // The value itself is payload content and stays out of the message.
  return new SpurError('FIELD_INVALID', `Invalid ${type} value: ${reason}`, {
    details: { type, ...details },
  });
}

/**
 * Validates the grammar's `decimals` before it sizes any string: a non-integer, a negative value or
 * one above `MAX_NUMERIC_DIGITS` is `GRAMMAR_INVALID` (SPEC-Q-155).
 */
function checkDecimals(decimals: number | undefined): number {
  const d = decimals ?? 0;
  if (!Number.isInteger(d) || d < 0 || d > MAX_NUMERIC_DIGITS) {
    throw new SpurError(
      'GRAMMAR_INVALID',
      `Field decimals must be an integer from 0 to ${MAX_NUMERIC_DIGITS}`,
    );
  }
  return d;
}

function checkMin(min: number | undefined): void {
  if (min !== undefined && (!Number.isInteger(min) || min < 0 || min > MAX_NUMERIC_DIGITS)) {
    throw new SpurError(
      'GRAMMAR_INVALID',
      `Field min must be an integer from 0 to ${MAX_NUMERIC_DIGITS}`,
    );
  }
}

function tooManyDigits(type: EdiNumericType) {
  return invalid(type, `more than ${MAX_NUMERIC_DIGITS} digits`, { max: MAX_NUMERIC_DIGITS });
}

/** Reads an `N` field: digits with an optional sign, `decimals` of them implied after the mark. */
export function parseN(text: string, spec: NumericFieldSpec = {}): Decimal {
  const decimals = checkDecimals(spec.decimals);
  const match = N_TEXT.exec(text);
  if (!match) throw invalid('N', 'expected digits with an optional sign');
  const [, sign, digits] = match as unknown as [string, string, string];
  if (digits.length > MAX_NUMERIC_DIGITS) throw tooManyDigits('N');
  const padded = digits.padStart(decimals + 1, '0');
  const point = padded.length - decimals;
  const plain = decimals === 0 ? padded : `${padded.slice(0, point)}.${padded.slice(point)}`;
  return new Decimal(`${sign === '-' ? '-' : ''}${plain}`);
}

function rPattern(mark: DecimalMark): RegExp {
  const m = mark === '.' ? '\\.' : ',';
  return new RegExp(`^([+-]?)(?:(\\d+)(?:${m}(\\d*))?|${m}(\\d+))$`);
}
const R_TEXT: Readonly<Record<DecimalMark, RegExp>> = { '.': rPattern('.'), ',': rPattern(',') };

/** Reads an `R` field written with the grammar's decimal mark and an optional sign. */
export function parseR(text: string, spec: NumericFieldSpec = {}): Decimal {
  // R does not scale by decimals, but a grammar value past the bound is refused here too.
  if (spec.decimals !== undefined) checkDecimals(spec.decimals);
  const mark = spec.decimalMark ?? '.';
  const match = R_TEXT[mark].exec(text);
  if (!match) throw invalid('R', `expected a decimal number with decimal mark "${mark}"`);
  const [, sign, int, frac, onlyFrac] = match;
  if ((int?.length ?? 0) + (frac ?? onlyFrac ?? '').length > MAX_NUMERIC_DIGITS) {
    throw tooManyDigits('R');
  }
  const plain = onlyFrac === undefined ? `${int}.${frac || '0'}` : `0.${onlyFrac}`;
  return new Decimal(`${sign === '-' ? '-' : ''}${plain}`);
}

/**
 * A plain decimal string: optional sign, digits with an optional `.` fraction, optional exponent.
 * decimal.js would also read `0x`, `0b` and `0o` prefixes, `Infinity` and `NaN`; those are refused.
 */
const DECIMAL_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function toDecimal(value: Decimal | string, type: EdiNumericType): Decimal {
  if (typeof value !== 'string') {
    if (!value.isFinite()) throw invalid(type, 'not a finite number');
    return value;
  }
  if (!DECIMAL_TEXT.test(value)) throw invalid(type, 'not a decimal number');
  const d = new Decimal(value);
  // An exponent past decimal.js's range overflows to Infinity.
  if (!d.isFinite()) throw invalid(type, 'not a finite number');
  return d;
}

/**
 * Integer digits `d` needs in plain notation, from its exponent alone (no digits are built):
 * at least one, for the `0` before a fraction.
 */
function integerDigits(d: Decimal): number {
  return d.isZero() ? 1 : Math.max(1, d.e + 1);
}

/**
 * Checks the digit count of a value before it is written: against the field's `max`, then against
 * `MAX_NUMERIC_DIGITS`. `extra` is the fraction digits written after the integer part.
 */
function checkLength(type: EdiNumericType, spec: NumericFieldSpec, int: number, extra: number) {
  checkMin(spec.min);
  const total = int + extra;
  if (spec.max !== undefined && total > spec.max) {
    throw invalid(type, `more than ${spec.max} digits`, { max: spec.max });
  }
  if (total > MAX_NUMERIC_DIGITS) throw tooManyDigits(type);
}

function padDigits(digits: string, spec: NumericFieldSpec, extra = 0) {
  return spec.min === undefined ? digits : digits.padStart(spec.min - extra, '0');
}

/**
 * Writes an `N` field: the value scaled by `decimals`, digits only, with a leading `-` when
 * negative and leading zeros up to `min` (the sign is not counted). A value with more decimal
 * places than the field holds, or more digits than `max` or `MAX_NUMERIC_DIGITS`, is
 * `FIELD_INVALID`, never rounded.
 */
export function formatN(value: Decimal | string, spec: NumericFieldSpec = {}): EdiInteger {
  const decimals = checkDecimals(spec.decimals);
  const d = toDecimal(value, 'N');
  // Both checks read only the exponent and digit count, so they are cheap for any magnitude.
  if (d.decimalPlaces() > decimals) {
    throw invalid('N', `more than ${decimals} decimal places`, { decimals });
  }
  // Scaled by 10^decimals, a non-zero value is an integer whose leading digit sits at d.e + decimals.
  checkLength('N', spec, d.isZero() ? 1 : d.e + decimals + 1, 0);
  // At most MAX_NUMERIC_DIGITS significant digits, below the precision: the shift is exact.
  const scaled = d.isZero() ? d : d.times(new Decimal(10).pow(decimals));
  const digits = padDigits(scaled.abs().toFixed(0), spec);
  return `${scaled.isNegative() && !scaled.isZero() ? '-' : ''}${digits}` as EdiInteger;
}

/**
 * Writes an `R` field with the grammar's decimal mark: exactly `decimals` places when set (a value
 * with more places is `FIELD_INVALID`), otherwise as few as needed; leading zeros are added until
 * the integer and fraction digits together reach `min` (sign and decimal mark are not counted).
 * More digits than `max` or `MAX_NUMERIC_DIGITS` is `FIELD_INVALID`, never rounded.
 */
export function formatR(value: Decimal | string, spec: NumericFieldSpec = {}): EdiDecimal {
  const d = toDecimal(value, 'R');
  const places = d.decimalPlaces();
  let fractionDigits = places;
  if (spec.decimals !== undefined) {
    const decimals = checkDecimals(spec.decimals);
    if (places > decimals) {
      throw invalid('R', `more than ${decimals} decimal places`, { decimals });
    }
    fractionDigits = decimals;
  }
  checkLength('R', spec, integerDigits(d), fractionDigits);
  const fixed = d.abs().toFixed(fractionDigits);
  const [int = '', frac] = fixed.split('.');
  const paddedInt = padDigits(int, spec, frac?.length ?? 0);
  const mark = spec.decimalMark ?? '.';
  const body = frac === undefined ? paddedInt : `${paddedInt}${mark}${frac}`;
  return `${d.isNegative() && !d.isZero() ? '-' : ''}${body}` as EdiDecimal;
}

/** Reads an `N` or `R` field by type. */
export function parseNumeric(type: EdiNumericType, text: string, spec?: NumericFieldSpec): Decimal {
  return type === 'N' ? parseN(text, spec) : parseR(text, spec);
}

/** Writes an `N` or `R` field by type. */
export function formatNumeric(
  type: EdiNumericType,
  value: Decimal | string,
  spec?: NumericFieldSpec,
): EdiNumeric {
  return type === 'N' ? formatN(value, spec) : formatR(value, spec);
}
