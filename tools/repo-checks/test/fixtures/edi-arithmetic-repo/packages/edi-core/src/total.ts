import type { EdiDecimal } from '../../../../edi-arithmetic/types.ts';

export function total(quantity: EdiDecimal, price: EdiDecimal): string {
  return String(quantity + price);
}
