/**
 * Branded EDI numeric values (REQ-CON-005). They are the text of an `N` or `R` field and stay
 * strings; arithmetic goes through `Decimal` only. `tools/repo-checks` (REQ-CON-005 check, Q-033)
 * rejects any arithmetic operator applied to a value whose type carries `__ediValue`.
 */
export type EdiNumericType = 'N' | 'R';

/** Text of an `N` field: an integer with implied decimals, for example `12345` for 123.45. */
export type EdiInteger = string & { readonly __ediValue: 'N' };

/** Text of an `R` field: a decimal written with the grammar's decimal mark. */
export type EdiDecimal = string & { readonly __ediValue: 'R' };

export type EdiNumeric = EdiInteger | EdiDecimal;

/** Grammar decimal mark (`syntax.decimalMark`). */
export type DecimalMark = '.' | ',';

/** The grammar field properties number conversion needs. */
export interface NumericFieldSpec {
  /** `N`: implied decimal places. `R`: fixed decimal places on write when set. */
  readonly decimals?: number;
  /** Minimum length in digits; shorter values get leading zeros on write. */
  readonly min?: number;
  /** Maximum length in digits. */
  readonly max?: number;
  /** `R` only; defaults to `.`. */
  readonly decimalMark?: DecimalMark;
}
