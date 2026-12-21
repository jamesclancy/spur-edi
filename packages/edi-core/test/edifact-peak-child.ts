// Child process of the EDIFACT peak memory tests (REQ-GRM-005). The parent passes the grammar
// document as JSON on stdin and a case name and size as arguments, and runs this file under a
// small --max-old-space-size: the case passes when tokenizing and reading every record completes
// inside it. It prints the heap in use after setup, so the parent can set the limit above it.
import { type GrammarDocument, grammarSource, loadGrammar } from '@spur/grammar';
import { tokenizeEdifact } from '../src/index.ts';
import { PEAK_CASES as cases, type PeakCase } from './edifact-peak-cases.ts';

const [name = '', size = '0'] = process.argv.slice(2);
if (!Object.hasOwn(cases, name)) throw new Error(`unknown case ${name}`);
const make = cases[name as PeakCase];
let json = '';
for await (const chunk of process.stdin) json += String(chunk);
const doc = JSON.parse(json) as GrammarDocument;
const grammar = loadGrammar('edifact/ORDERS_D96A@1', grammarSource([doc])).compiled;
const input = Uint8Array.from(Buffer.from(make(Number(size)), 'latin1'));
// Warm up the code paths on a tiny input, so compiled code is part of the baseline.
for (const _ of tokenizeEdifact(Uint8Array.from(Buffer.from(cases.orders(2))), grammar).records);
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
