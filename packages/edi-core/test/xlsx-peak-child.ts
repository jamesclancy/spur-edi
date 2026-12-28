// Child process of the xlsx hostile-input memory tests (WP-705 review, S1 to S4). It builds one
// hostile workbook, then tokenizes it and reads every record, and prints how far the resident set
// grew past the peak before tokenizing, and how long tokenizing took. For `expand` it also times
// inflating the whole hostile stream, which the codec must not do. The `amplify-*` cases (S6) go
// on through what the parse stage does with a tree: CdxWriter.append's JSON, Buffer and zstd.

// biome-ignore lint/style/noRestrictedImports: a test harness reading the sample grammar; the codec does no I/O (REQ-CON-002).
import { readFileSync } from 'node:fs';
import { constants, zstdCompressSync } from 'node:zlib';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { deflateSync, Inflate, strToU8 } from 'fflate';
import {
  createCodecRegistry,
  MAX_XLSX_CELL_CHARS,
  parseDocument,
  xlsxCodec,
} from '../src/index.ts';
import {
  amplifyingWorkbook,
  claimingParts,
  expandingSheet,
  wideRowsSheet,
  withSheet,
} from './xlsx-zip.ts';

const MIB = 1024 * 1024;
const name = process.argv[2] ?? 'wide';
const doc = parseGrammar(
  readFileSync(
    new URL('../../grammar-packs/samples/xlsx/acme_order_v1.sample.yaml', import.meta.url),
    'utf8',
  ),
  'yaml',
);
const grammar = loadGrammar('xlsx/acme_order_v1@1', grammarSource([doc])).compiled;

const EXPANSION = 512 * MIB;
let stream: Uint8Array | undefined;
let input: Uint8Array;
if (name === 'wide') {
  const xml = wideRowsSheet(8000);
  input = withSheet(deflateSync(xml), xml.length);
} else if (name === 'deep') {
  const xml = strToU8(`<worksheet><sheetData>${'<x>'.repeat(400_000)}`);
  input = withSheet(deflateSync(xml), xml.length);
} else if (name === 'claims-over') {
  input = claimingParts(256 * MIB - 1);
} else if (name === 'claims-under') {
  input = claimingParts(60 * MIB);
} else if (name === 'amplify-4m') {
  input = amplifyingWorkbook(4 * MIB, 110);
} else if (name === 'amplify-8m') {
  input = amplifyingWorkbook(8 * MIB, 200);
} else if (name === 'amplify-cells') {
  input = amplifyingWorkbook(MAX_XLSX_CELL_CHARS, 4200);
} else {
  stream = expandingSheet(EXPANSION);
  input = withSheet(stream, 2000);
}

const gc = (globalThis as { gc?: () => void }).gc;
gc?.();
const before = process.resourceUsage().maxRSS * 1024;
const start = performance.now();
let records = 0;
let issues: string[];
let storedBytes: number | undefined;
if (name.startsWith('amplify')) {
  const parsed = parseDocument(input, grammar, { registry: createCodecRegistry() });
  // What CdxWriter.append does with each tree (packages/engine/src/cdx/writer.ts).
  const frame = zstdCompressSync(Buffer.from(JSON.stringify(parsed.tree), 'utf8'), {
    params: { [constants.ZSTD_c_checksumFlag]: 1 },
  });
  storedBytes = frame.length;
  records = parsed.tree.c?.length ?? 0;
  issues = parsed.issues
    .filter((i) => i.code !== 'PARSE_STRUCTURE' || i.message.includes('pass'))
    .map((i) => i.message);
} else {
  const result = xlsxCodec.tokenize(input, grammar);
  for (const _ of result.records) records++;
  issues = result.issues.map((i) => i.message);
}
const ms = performance.now() - start;
const peak = process.resourceUsage().maxRSS * 1024;

let fullMs: number | undefined;
if (stream !== undefined) {
  // What decoding everything costs: the codec must stop long before this.
  const t = performance.now();
  let total = 0;
  const inflate = new Inflate((chunk) => {
    total += chunk.length;
  });
  inflate.push(stream, true);
  fullMs = performance.now() - t;
  if (total !== EXPANSION + 22) throw new Error(`expanded to ${total}`);
}

process.stdout.write(
  JSON.stringify({
    growthMib: Math.max(0, peak - before) / MIB,
    ms,
    fullMs,
    records,
    storedBytes,
    issues: issues.slice(0, 5),
    issueCount: issues.length,
  }),
);
