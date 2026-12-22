import { SpurError } from '@spur/domain';
import { Decimal, parseR } from '@spur/edi-core';

// Scalar values crossing between a mapping and the tree (REQ-CON-005). Tree values are strings;
// numbers and decimals are written as canonical decimal text and never pass through float
// arithmetic. Messages name paths and fields, never document values.

/** `MAPPING_ERROR`: the mapping used the SDK in a way the contract does not allow. */
export const mappingError = (message: string): SpurError => new SpurError('MAPPING_ERROR', message);

/** Throws `MAPPING_ERROR` unless `value` is a string; paths and field addresses are strings. */
export function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string') throw mappingError(`${what} must be a string`);
  return value;
}

/**
 * The tree text of a field value: a string as it is, a number or `Decimal` as plain decimal text
 * (no exponent). `null` clears the field; `undefined` leaves it alone.
 */
export function fieldText(value: unknown, field: string): string | null | undefined {
  if (value === null || value === undefined || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw mappingError(`Field ${field} was given a number that is not finite`);
    // The number's shortest round-trip digits, in plain notation; no arithmetic is done.
    return new Decimal(value).toString();
  }
  if (Decimal.isDecimal(value)) {
    // A Decimal from another decimal.js configuration still prints in plain notation here.
    const d = new Decimal(value as Decimal);
    if (!d.isFinite()) throw mappingError(`Field ${field} was given a Decimal that is not finite`);
    return d.toString();
  }
  throw mappingError(`Field ${field} must be a string, number, Decimal or null`);
}

/**
 * Reads tree text as a `Decimal`: an `R` value with `.` or `,` as the decimal mark, or the digits
 * of an `N` value, with an optional sign. Anything else is `MAPPING_ERROR`.
 */
// SPEC-Q-238 (decided): the tree does not carry the grammar's decimal mark, so either mark is
// read.
export function parseDecimalText(text: string, path: string, field: string): Decimal {
  for (const decimalMark of ['.', ','] as const) {
    try {
      return parseR(text, { decimalMark });
    } catch {
      // Try the other mark.
    }
  }
  throw mappingError(`Field ${field} at ${path} is not a decimal number`);
}
