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

const N_TEXT = /^([+-]?)(\d+)$/;

function invalid(type: EdiNumericType, reason: string, details: Record<string, unknown> = {}) {
  // The value itself is payload content and stays out of the message.
  return new SpurError('FIELD_INVALID', `Invalid ${type} value: ${reason}`, {
    details: { type, ...details },
  });
}

function checkDecimals(decimals: number | undefined): number {
  const d = decimals ?? 0;
  if (!Number.isInteger(d) || d < 0) {
    throw new SpurError('GRAMMAR_INVALID', 'Field decimals must be a non-negative integer');
  }
  return d;
}

/** Reads an `N` field: digits with an optional sign, `decimals` of them implied after the mark. */
export function parseN(text: string, spec: NumericFieldSpec = {}): Decimal {
  const decimals = checkDecimals(spec.decimals);
  const match = N_TEXT.exec(text);
  if (!match) throw invalid('N', 'expected digits with an optional sign');
  const [, sign, digits] = match as unknown as [string, string, string];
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
  const mark = spec.decimalMark ?? '.';
  const match = R_TEXT[mark].exec(text);
  if (!match) throw invalid('R', `expected a decimal number with decimal mark "${mark}"`);
  const [, sign, int, frac, onlyFrac] = match;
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

function padDigits(digits: string, spec: NumericFieldSpec, type: EdiNumericType, extra = 0) {
  if (spec.max !== undefined && digits.length + extra > spec.max) {
    throw invalid(type, `more than ${spec.max} digits`, { max: spec.max });
  }
  return spec.min === undefined ? digits : digits.padStart(spec.min - extra, '0');
}

/**
 * Writes an `N` field: the value scaled by `decimals`, digits only, with a leading `-` when
 * negative and leading zeros up to `min` (the sign is not counted). A value with more decimal
 * places than the field holds is `FIELD_INVALID`, never rounded.
 */
export function formatN(value: Decimal | string, spec: NumericFieldSpec = {}): EdiInteger {
  const decimals = checkDecimals(spec.decimals);
  const scaled = toDecimal(value, 'N').times(new Decimal(10).pow(decimals));
  if (!scaled.isInteger()) {
    throw invalid('N', `more than ${decimals} decimal places`, { decimals });
  }
  const digits = padDigits(scaled.abs().toFixed(0), spec, 'N');
  return `${scaled.isNegative() && !scaled.isZero() ? '-' : ''}${digits}` as EdiInteger;
}

/**
 * Writes an `R` field with the grammar's decimal mark: exactly `decimals` places when set (a value
 * with more places is `FIELD_INVALID`), otherwise as few as needed; leading zeros are added until
 * the integer and fraction digits together reach `min` (sign and decimal mark are not counted).
 */
export function formatR(value: Decimal | string, spec: NumericFieldSpec = {}): EdiDecimal {
  const d = toDecimal(value, 'R');
  let fixed: string;
  if (spec.decimals === undefined) {
    fixed = d.abs().toFixed();
  } else {
    const decimals = checkDecimals(spec.decimals);
    if (d.decimalPlaces() > decimals) {
      throw invalid('R', `more than ${decimals} decimal places`, { decimals });
    }
    fixed = d.abs().toFixed(decimals);
  }
  const [int = '', frac] = fixed.split('.');
  const paddedInt = padDigits(int, spec, 'R', frac?.length ?? 0);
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
