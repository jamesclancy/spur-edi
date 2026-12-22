// A seeded pseudo-random generator (mulberry32), so the same seed gives byte-identical inputs on
// every machine and every Node version and G1 runs stay comparable (WP-113 AC6). Not for secrets.

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** Invented words for free text; no real product or business data. */
const WORDS = [
  'BOLT',
  'PANEL',
  'WIDGET',
  'GASKET',
  'BRACKET',
  'HINGE',
  'VALVE',
  'SPRING',
  'CABLE',
  'FILTER',
  'STEEL',
  'BLUE',
  'LARGE',
  'COATED',
  'SPARE',
  'ROUND',
  'FLAT',
  'HEAVY',
  'LIGHT',
  'GREEN',
] as const;

export class Rng {
  #state: number;

  constructor(seed: number) {
    this.#state = seed >>> 0;
  }

  /** A float in `[0, 1)`. */
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** An integer in `[min, max]`. */
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** `n` decimal digits. */
  digits(n: number): string {
    let out = '';
    for (let i = 0; i < n; i++) out += String(this.int(0, 9));
    return out;
  }

  /** `n` upper-case letters and digits. */
  alnum(n: number): string {
    let out = '';
    for (let i = 0; i < n; i++) out += ALNUM[this.int(0, ALNUM.length - 1)];
    return out;
  }

  /** Words separated by spaces, exactly `n` characters long. */
  text(n: number): string {
    let out = '';
    while (out.length < n) out += `${WORDS[this.int(0, WORDS.length - 1)]} `;
    return out.slice(0, n).trimEnd().padEnd(n, 'X');
  }

  /** A decimal with `whole` integer digits at most and two decimals, no leading zeros. */
  amount(whole: number): string {
    return `${this.int(1, 10 ** whole - 1)}.${this.digits(2)}`;
  }
}
