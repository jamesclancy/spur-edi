// Child process of the xlsx stored-tree memory tests (WP-705 review rounds 2 and 3, S6). It builds
// a workbook whose one shared string, 32,767 characters of one kind, is referenced by 2,100 rows,
// parses it with the default codecs and stores the tree through the parse stage's real
// `appendTree` (CdxWriter: JSON, UTF-8 Buffer, zstd). It prints how far the resident set grew.
import { readFileSync } from 'node:fs';
import {
  buildXlsxWorkbook,
  createCodecRegistry,
  MAX_XLSX_CELL_CHARS,
  parseDocument,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { CdxWriter } from '../../src/cdx/writer.ts';
import { appendTree } from '../../src/parse/stage.ts';

const UNITS: Record<string, string> = { control: '\u0001', quote: '"', euro: '€', ascii: 'A' };
const unit = UNITS[process.argv[2] ?? 'ascii'] ?? 'A';
const sample = readFileSync(
  new URL('../../../grammar-packs/samples/xlsx/acme_order_v1.sample.yaml', import.meta.url),
  'utf8',
);
const grammar = loadGrammar(
  'xlsx/acme_order_v1@1',
  grammarSource([parseGrammar(sample, 'yaml')]),
).compiled;
const big = unit.repeat(MAX_XLSX_CELL_CHARS);
const header = ['recordType', 'orderNumber', 'orderDate', 'buyer'];
const rows = Array.from({ length: 2100 }, (_, i) => ['HDR', `PO-${i}`, null, null, null, big]);
let input: Uint8Array | undefined = buildXlsxWorkbook(
  [{ name: 'Orders', rows: [header, ...rows] }],
  {
    sharedStrings: true,
  },
);
rows.length = 0;

(globalThis as { gc?: () => void }).gc?.();
const before = process.resourceUsage().maxRSS * 1024;
const parsed = parseDocument(input, grammar, { registry: createCodecRegistry() });
input = undefined;
const cdx = new CdxWriter();
const record = appendTree(cdx, '0f3a5e2c-6a1b-4c1d-9e8f-123456789abc', parsed.tree, false, grammar);
const peak = process.resourceUsage().maxRSS * 1024;
process.stdout.write(
  JSON.stringify({
    growthMib: Math.max(0, peak - before) / (1024 * 1024),
    stored: record !== undefined,
    orders: parsed.tree.c?.length ?? 0,
    stopped: parsed.issues.some((i) => i.message.includes('bytes as stored')),
  }),
);
