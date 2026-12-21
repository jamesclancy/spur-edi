// Child process of the EDIFACT peak memory tests (REQ-GRM-005). The parent passes the grammar
// document as JSON on stdin and a case name and size as arguments, and runs this file under a
// small --max-old-space-size: the case passes when tokenizing and reading every record completes
// inside it. It prints the heap in use after setup, so the parent can set the limit above it.
import { type GrammarDocument, grammarSource, loadGrammar } from '@spur/grammar';
import { tokenizeEdifact } from '../src/index.ts';

const UNB = "UNB+UNOC:3+SENDER1:14+RECEIVER1:ZZ+261221:1200+REF1'";

const cases: Record<string, (n: number) => string> = {
  interchanges: (n) => `${UNB}UNZ+0+REF1'`.repeat(n),
  unb: (n) => UNB.repeat(n),
  groups: (n) => `${UNB}${"UNG+ORDERS+G:14+R:ZZ+261221:1200+1'UNE+0+1'".repeat(n)}UNZ+${n}+REF1'`,
  ung: (n) => `${UNB}${"UNG'".repeat(n)}`,
  unh: (n) => `${UNB}${"UNH'".repeat(n)}`,
  release: (n) => `${UNB}UNH+1+ORDERS:D:96A:UN'FTX+AAI+++${'?+'.repeat(n)}'UNT+3+1'UNZ+1+REF1'`,
  orders: (n) =>
    `${UNB}${"UNH+1+ORDERS:D:96A:UN'BGM+220+PO-12345+9'DTM+137:20261221:102'NAD+BY+5412345000013::9'LIN+1++4000862141404:EN'QTY+21:48.5'UNS+S'UNT+8+1'".repeat(n)}UNZ+${n}+REF1'`,
};

const [name = '', size = '0'] = process.argv.slice(2);
const make = cases[name];
if (make === undefined) throw new Error(`unknown case ${name}`);
let json = '';
for await (const chunk of process.stdin) json += String(chunk);
const doc = JSON.parse(json) as GrammarDocument;
const grammar = loadGrammar('edifact/ORDERS_D96A@1', grammarSource([doc])).compiled;
const input = Uint8Array.from(Buffer.from(make(Number(size)), 'latin1'));
// Warm up the code paths on a tiny input, so compiled code is part of the baseline.
for (const _ of tokenizeEdifact(Uint8Array.from(Buffer.from(cases.orders?.(2) ?? '')), grammar)
  .records);
const gc = (globalThis as { gc?: () => void }).gc;
gc?.();
gc?.();
const baseline = process.memoryUsage().heapUsed;
const result = tokenizeEdifact(input, grammar);
let records = 0;
for (const _ of result.records) records++;
process.stdout.write(
  JSON.stringify({ baseline, bytes: input.length, records, issues: result.issues.length }),
);
