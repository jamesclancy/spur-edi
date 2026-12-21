import type { EdiDecimal, EdiInteger, EdiNumeric } from './types.ts';

export function total(quantity: EdiDecimal, price: EdiDecimal): string {
  return String(quantity + price);
}

export function scale(qty: EdiInteger | undefined, factor: number): number {
  let n = 0;
  n += qty as EdiInteger;
  return (qty as EdiInteger) * factor + n;
}

export function misc<T extends EdiNumeric>(value: T): number {
  let copy = value as unknown as EdiInteger;
  copy++;
  return -value + 2 ** 3;
}
