// Inputs of the EDIFACT peak memory tests, shared by the test and its child process.
const UNB = "UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1'";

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

export type PeakCase = keyof typeof PEAK_CASES;
