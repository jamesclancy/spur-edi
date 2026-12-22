// Child process of the EDIFACT peak memory tests (REQ-GRM-005). The parent passes the grammar
// document as JSON on stdin and a case name and size as arguments, and runs this file under a
// small --max-old-space-size: the case passes when tokenizing and reading every record completes
// inside it. It prints the heap in use after setup, so the parent can set the limit above it, and
// what the envelope store keeps: `stored`, the array buffer growth while tokenizing (the limit
// covers the V8 heap only, so the parent takes it off the limit), and `retained`, the heap and
// array buffer growth with only the interchange and message lists held (WP-117).
import { type GrammarDocument, grammarSource, loadGrammar } from '@spur/grammar';
import { tokenizeEdifact } from '../src/index.ts';
import { PEAK_CASES as cases, isPeakCase, peakInput } from './edifact-peak-cases.ts';

const [name = '', size = '0'] = process.argv.slice(2);
if (!isPeakCase(name)) throw new Error(`unknown case ${name}`);
let json = '';
for await (const chunk of process.stdin) json += String(chunk);
const doc = JSON.parse(json) as GrammarDocument;
const grammar = loadGrammar('edifact/ORDERS_D96A@1', grammarSource([doc])).compiled;
const input = peakInput(name, Number(size));
// Warm up the code paths on a tiny input, so compiled code is part of the baseline.
for (const _ of tokenizeEdifact(Uint8Array.from(Buffer.from(cases.orders(2))), grammar).records);
const gc = (globalThis as { gc?: () => void }).gc;
const used = () => {
  gc?.();
  gc?.();
  const m = process.memoryUsage();
  return { heap: m.heapUsed, buffers: m.arrayBuffers };
};
const before = used();
const baseline = before.heap;
let result: ReturnType<typeof tokenizeEdifact> | undefined = tokenizeEdifact(input, grammar);
let records = 0;
for (const _ of result.records) records++;
const issues = result.issues.length;
const lists = { interchanges: result.interchanges, messages: result.messages };
const stored = used().buffers - before.buffers;
result = undefined;
const after = used();
const retained = after.heap + after.buffers - before.heap - before.buffers;
process.stdout.write(
  JSON.stringify({
    baseline,
    bytes: input.length,
    records,
    issues,
    stored,
    retained,
    interchanges: lists.interchanges?.length ?? 0,
    messages: lists.messages.length,
  }),
);
