// Stand-ins for the edi-core branded types and Decimal, so the fixture compiles on its own.
export type EdiInteger = string & { readonly __ediValue: 'N' };
export type EdiDecimal = string & { readonly __ediValue: 'R' };
export type EdiNumeric = EdiInteger | EdiDecimal;

export declare class Decimal {
  constructor(value: string);
  plus(other: Decimal | string): Decimal;
  minus(other: Decimal | string): Decimal;
  times(other: Decimal | string): Decimal;
  toString(): string;
}
