// The seeded ORDERS D96A message the benchmark measures (WP-207, Q-229): one interchange with one
// message of `lines` order lines (LIN and QTY+21 each), in the shape the section 10 example reads.
// Party codes and item numbers are invented digits.
import { Rng } from './random.ts';

/** The EDIFACT text of one ORDERS message with `lines` lines; the same seed gives the same bytes. */
export function generateOrders(seed: number, lines: number): string {
  const rng = new Rng(seed);
  const po = `PO-${rng.digits(8)}`;
  const day = String(rng.int(1, 28)).padStart(2, '0');
  const segments = [
    "UNH+1+ORDERS:D:96A:UN'",
    `BGM+220+${po}+9'`,
    `DTM+137:202612${day}:102'`,
    `NAD+BY+${rng.digits(13)}::9'`,
    `NAD+SU+${rng.digits(13)}::9'`,
  ];
  for (let i = 1; i <= lines; i++) {
    segments.push(`LIN+${i}++${rng.digits(13)}:EN'`);
    const whole = rng.int(1, 9999);
    const quantity = rng.int(0, 3) === 0 ? `${whole}.${rng.digits(2)}` : String(whole);
    segments.push(`QTY+21:${quantity}'`);
  }
  segments.push("UNS+S'");
  segments.push(`UNT+${segments.length + 1}+1'`);
  return [
    `UNB+UNOC:3+${rng.digits(13)}:14+${rng.digits(13)}:14+2612${day}:0930+BENCH${seed}'`,
    ...segments,
    `UNZ+1+BENCH${seed}'`,
  ].join('');
}
