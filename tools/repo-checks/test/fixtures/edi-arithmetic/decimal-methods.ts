import { Decimal, type EdiDecimal } from './types.ts';

export function total(quantity: EdiDecimal, price: EdiDecimal): string {
  return new Decimal(quantity).plus(price).toString();
}

export function label(quantity: EdiDecimal, lines: number): string {
  // Plain numbers and strings stay unrestricted.
  const next = lines + 1;
  return `${quantity} x ${next * 2}`;
}
