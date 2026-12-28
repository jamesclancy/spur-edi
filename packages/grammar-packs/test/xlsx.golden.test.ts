// WP-705 golden cases for the xlsx codec (section 17 Golden) on the invented ACME order workbook
// sample (Q-743). Each case's `input.json` is the source: a tree the codec's writer writes, or the
// sheets `buildXlsxWorkbook` builds when the case needs cells the writer never writes (dates,
// formulas, a second sheet). The built workbook is committed as `expected-output.xlsx`; the
// committed workbook is read back to the expected tree and issues, per Q-743 point 3 (AC1).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildXlsxWorkbook,
  createCodecRegistry,
  type Node,
  parseDocument,
  serializeDocument,
  treeEquals,
  type XlsxSheet,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { runGoldenCases } from '@spur/test-fixtures';
import { expect } from 'vitest';

const sample = parseGrammar(
  readFileSync(new URL('../samples/xlsx/acme_order_v1.sample.yaml', import.meta.url), 'utf8'),
  'yaml',
);
const grammar = loadGrammar('xlsx/acme_order_v1@1', grammarSource([sample])).compiled;
const registry = createCodecRegistry();
const root = fileURLToPath(new URL('../golden/', import.meta.url));

type Source = { tree: Node } | { sheets: XlsxSheet[]; sharedStrings?: boolean };

runGoldenCases(
  'xlsx',
  (input, goldenCase) => {
    const source = JSON.parse(input.toString('utf8')) as Source;
    let built: Uint8Array;
    if ('tree' in source) {
      const written = serializeDocument(source.tree, grammar, { registry });
      expect(written.issues).toEqual([]);
      built = written.bytes;
    } else {
      built = buildXlsxWorkbook(source.sheets, { sharedStrings: source.sharedStrings === true });
    }
    const committed = join(goldenCase.dir, 'expected-output.xlsx');
    const stored = existsSync(committed) ? readFileSync(committed) : undefined;
    const parsed = parseDocument(stored?.length ? stored : built, grammar, { registry });
    // AC2: a tree the writer wrote reads back semantically equal (REQ-GRM-006).
    if ('tree' in source) expect(treeEquals(parsed.tree, source.tree)).toBe(true);
    return { output: built, tree: parsed.tree, issues: parsed.issues };
  },
  { root },
);
