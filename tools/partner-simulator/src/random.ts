import { createHash } from 'node:crypto';

/**
 * A seeded random source: SHA-256 over the seed and a counter, so the same seed gives the same
 * sequence on every platform and Node version (AC6). Not for anything secret.
 */
export class SeededRandom {
  readonly seed: string;
  #counter = 0;
  #pool: Buffer = Buffer.alloc(0);
  #offset = 0;

  constructor(seed: string | number) {
    this.seed = String(seed);
  }

  /** A child source whose sequence depends only on this seed and the label. */
  fork(label: string): SeededRandom {
    return new SeededRandom(`${this.seed}/${label}`);
  }

  /** An unsigned 32-bit integer. */
  uint32(): number {
    if (this.#offset + 4 > this.#pool.length) {
      this.#pool = createHash('sha256').update(`${this.seed}#${this.#counter}`).digest();
      this.#counter += 1;
      this.#offset = 0;
    }
    const value = this.#pool.readUInt32BE(this.#offset);
    this.#offset += 4;
    return value;
  }

  /** An integer in [min, max], both inclusive. */
  int(min: number, max: number): number {
    return min + (this.uint32() % (max - min + 1));
  }

  pick<T>(items: readonly T[]): T {
    const item = items[this.int(0, items.length - 1)];
    if (item === undefined) throw new RangeError('pick from an empty list');
    return item;
  }

  /** A string of decimal digits, first digit not zero. */
  digits(length: number): string {
    let out = String(this.int(1, 9));
    while (out.length < length) out += String(this.int(0, 9));
    return out;
  }
}
