// Inputs of the EDIFACT peak memory tests, shared by the test and its child process.
const UNB = "UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1'";

/** Length of one interchange `tinyInterchanges` writes. */
export const TINY_BYTES = 200;

/** The reference of interchange `i` and of its message, and its sender id. */
export const tinyIds = (i: number) => {
  const n = String(i).padStart(8, '0');
  return { reference: `IC${n}`, message: `M${n}`, sender: `SENDER${i % 1000}` };
};

/** Interchange `i` of `tinyInterchanges`: TINY_BYTES of Latin-1 text. */
export function tinyInterchange(i: number): string {
  const { reference, message, sender } = tinyIds(i);
  const head = `UNB+UNOC:3+${sender}:14+RECEIVER1:ZZ+261221:1200+${reference}'UNH+${message}+ORDERS:D:96A:UN'BGM+220+PO`;
  const tail = `+9'UNT+3+${message}'UNZ+1+${reference}'`;
  return `${head}${'0'.repeat(TINY_BYTES - head.length - tail.length)}${tail}`;
}

/**
 * `n` minimal single-message interchanges of exactly TINY_BYTES each (WP-117, Q-198): every one
 * with its own control and message references, and the sender id cycling through 1,000 values.
 * Written straight into the bytes, so making a large input does not take twice its size.
 */
export function tinyInterchanges(n: number): Uint8Array {
  const bytes = Buffer.alloc(n * TINY_BYTES);
  for (let i = 0; i < n; i++) bytes.write(tinyInterchange(i), i * TINY_BYTES, 'latin1');
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
}

/** Inputs of the peak memory cases, each of `n` repeated units, Latin-1 so one byte a character. */
export const PEAK_CASES = {
  interchanges: (n) => `${UNB}UNZ+0+REF1'`.repeat(n),
  unb: (n) => UNB.repeat(n),
  groups: (n) => `${UNB}${"UNG+ORDERS+G:14+R:ZZ+261221:1200+1'UNE+0+1'".repeat(n)}UNZ+${n}+REF1'`,
  ung: (n) => `${UNB}${"UNG'".repeat(n)}`,
  unh: (n) => `${UNB}${"UNH'".repeat(n)}`,
  release: (n) => `${UNB}UNH+1+ORDERS:D:96A:UN'FTX+AAI+++${'?+'.repeat(n)}'UNT+3+1'UNZ+1+REF1'`,
  orders: (n) =>
    `${UNB}${"UNH+1+ORDERS:D:96A:UN'BGM+220+PO-12345+9'DTM+137:20261221:102'NAD+BY+5412345000013::9'LIN+1++4000862141404:EN'QTY+21:48.5'UNS+S'UNT+8+1'".repeat(n)}UNZ+${n}+REF1'`,
} satisfies Record<string, (n: number) => string>;

/** Inputs that are written as bytes, to keep the child's setup small. */
const PEAK_BYTES = { tiny: tinyInterchanges } satisfies Record<string, (n: number) => Uint8Array>;

export type PeakCase = keyof typeof PEAK_CASES | keyof typeof PEAK_BYTES;

/** The input of case `name` with `n` units. */
export function peakInput(name: PeakCase, n: number): Uint8Array {
  if (name === 'tiny') return PEAK_BYTES.tiny(n);
  return Uint8Array.from(Buffer.from(PEAK_CASES[name](n), 'latin1'));
}

export const isPeakCase = (name: string): name is PeakCase =>
  Object.hasOwn(PEAK_CASES, name) || Object.hasOwn(PEAK_BYTES, name);
