// Child process of the TRADACOMS peak memory tests (REQ-GRM-005, CR-043 point 5). It builds a
// case input of about `size` bytes, prints the heap in use after setup, then tokenizes it and
// reads every record. The parent runs it under a --max-old-space-size of that heap plus three
// times the input; the input bytes live outside the V8 heap and make the fourth.
// biome-ignore lint/style/noRestrictedImports: a test harness reading the sample grammar; the codec does no I/O (REQ-CON-002).
import { readFileSync } from 'node:fs';
import { parseGrammar } from '@spur/grammar';
import { tokenizeTradacoms } from '../src/index.ts';

const [name = 'orders', sizeArg = '0'] = process.argv.slice(2);
const size = Number(sizeArg);
const doc = parseGrammar(
  readFileSync(
    new URL('../../grammar-packs/samples/tradacoms/ZZDEMO_1.sample.yaml', import.meta.url),
    'utf8',
  ),
  'yaml',
);
const STX = "STX=ANAA:1+5012345000017:DEMO+5012345000024:DEMO+261226+TX1'";
const lines = Array.from({ length: 20 }, (_, i) => `ZLN=${i + 1}+ACME-${i}:Widget?+${i}+${i + 3}'`);
/** Message `ref` of each case: realistic lines, or one 60,000-character order number. */
const message = (ref: number): string =>
  name === 'long'
    ? `MHD=${ref}+ZZDEMO:1'ZHD=${'A'.repeat(60_000)}+261221'ZLN=1+A+3'MTR=4'`
    : `MHD=${ref}+ZZDEMO:1'ZHD=DEMO-${ref}+261221'${lines.join('')}MTR=23'`;
/** Legal release pairs: transmissions whose STX holds a 64,000-byte run of `?+`. */
const releases = `STX=ANAA:1+5012345000017:DEMO+5012345000024:DEMO+261226+TX1++${'?+'.repeat(32_000)}'END=0'`;
const parts = name === 'release' ? [] : [STX];
let length = parts[0]?.length ?? 0;
let n = 0;
while (length < size) {
  const m = name === 'release' ? releases : message(++n);
  parts.push(m);
  length += m.length;
}
if (name !== 'release') parts.push(`END=${n}'`);
let input: Uint8Array | undefined = Uint8Array.from(Buffer.from(parts.join(''), 'latin1'));
parts.length = 0;
// Warm up the code paths on a tiny input, so compiled code is part of the baseline.
for (const _ of tokenizeTradacoms(input.subarray(0, 2000), doc).records);
const gc = (globalThis as { gc?: () => void }).gc;
gc?.();
gc?.();
const baseline = process.memoryUsage().heapUsed;
const result = tokenizeTradacoms(input, doc);
// The long-value case keeps every record, as the tree builder does.
const kept: unknown[] = [];
let records = 0;
for (const record of result.records) {
  records++;
  if (name === 'long') kept.push(record);
}
const bytes = input.length;
input = undefined;
process.stdout.write(
  JSON.stringify({
    baseline,
    bytes,
    records,
    messages: n,
    kept: kept.length,
    interchanges: result.interchanges.length,
    issues: result.issues.length,
    documents: result.interchanges[0]?.documents.length ?? 0,
  }),
);
