// Child process of the TRADACOMS peak memory test (REQ-GRM-005, CR-043 point 5). It builds a
// transmission of about `size` bytes, prints the heap in use after setup, then tokenizes it and
// reads every record. The parent runs it under a --max-old-space-size of that heap plus three
// times the input; the input bytes live outside the V8 heap and make the fourth.
// biome-ignore lint/style/noRestrictedImports: a test harness reading the sample grammar; the codec does no I/O (REQ-CON-002).
import { readFileSync } from 'node:fs';
import { parseGrammar } from '@spur/grammar';
import { tokenizeTradacoms } from '../src/index.ts';

const size = Number(process.argv[2] ?? '0');
const doc = parseGrammar(
  readFileSync(
    new URL('../../grammar-packs/samples/tradacoms/ZZDEMO_1.sample.yaml', import.meta.url),
    'utf8',
  ),
  'yaml',
);
const lines = Array.from({ length: 20 }, (_, i) => `ZLN=${i + 1}+ACME-${i}:Widget?+${i}+${i + 3}'`);
const message = (ref: number): string =>
  `MHD=${ref}+ZZDEMO:1'ZHD=DEMO-${ref}+261221'${lines.join('')}MTR=23'`;
const parts = ["STX=ANAA:1+5012345000017:DEMO+5012345000024:DEMO+261226+TX1'"];
let length = parts[0]?.length ?? 0;
let n = 0;
while (length < size) {
  const m = message(++n);
  parts.push(m);
  length += m.length;
}
parts.push(`END=${n}'`);
let input: Uint8Array | undefined = Uint8Array.from(Buffer.from(parts.join(''), 'latin1'));
parts.length = 0;
// Warm up the code paths on a tiny input, so compiled code is part of the baseline.
for (const _ of tokenizeTradacoms(input.subarray(0, 2000), doc).records);
const gc = (globalThis as { gc?: () => void }).gc;
gc?.();
gc?.();
const baseline = process.memoryUsage().heapUsed;
const result = tokenizeTradacoms(input, doc);
let records = 0;
for (const _ of result.records) records++;
const bytes = input.length;
input = undefined;
process.stdout.write(
  JSON.stringify({
    baseline,
    bytes,
    records,
    messages: n,
    issues: result.issues.length,
    documents: result.interchanges[0]?.documents.length ?? 0,
  }),
);
