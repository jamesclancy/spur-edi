// WP-112 property suites (section 17 Property, REQ-GRM-006): for each sample grammar, trees
// generated from the grammar serialize, parse back to a semantically equal tree without error
// issues, and serialize again to the same bytes (canonical form).
import type { EffectiveGrammar } from '@spur/grammar';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  type TreeFromGrammarOptions,
  treeFromGrammar,
} from '../../../test-fixtures/src/arbitraries/index.ts';
import {
  type Issue,
  type Node,
  parseDocument,
  serializeDocument,
  treeEquals,
} from '../../src/index.ts';
import {
  edifactRecords,
  fillEdifactCounts,
  fillTradacomsCounts,
  fillX12Counts,
  idocRecords,
  tradacomsRecords,
  x12Records,
} from './envelopes.ts';
import {
  asNode,
  codeLists,
  errors,
  missingIssueFields,
  options,
  propertyParams,
  propertyTimeout,
  registry,
  sampleGrammar,
} from './helpers.ts';

const params = propertyParams();
const PRINTABLE_ASCII = Array.from({ length: 0x7f - 0x20 }, (_, i) =>
  String.fromCharCode(0x20 + i),
).join('');

/** Fails with the issues, so a counterexample report shows them. */
function expectNoErrors(issues: readonly Issue[], step: string): void {
  expect(errors(issues), step).toEqual([]);
  for (const issue of issues) expect(missingIssueFields(issue), step).toEqual([]);
}

function roundTrip(grammar: EffectiveGrammar, tree: Node): void {
  const first = serializeDocument(tree, grammar, options);
  expectNoErrors(first.issues, 'serialize');
  const parsed = parseDocument(first.bytes, grammar, options);
  expectNoErrors(parsed.issues, 'parse');
  // toEqual shows a diff; treeEquals is the semantic check (key order free, `c` optional).
  if (!treeEquals(parsed.tree, tree)) expect(parsed.tree).toEqual(tree);
  const second = serializeDocument(parsed.tree, grammar, options);
  expectNoErrors(second.issues, 'serialize again');
  expect(Buffer.from(second.bytes).equals(Buffer.from(first.bytes)), 'byte-equal').toBe(true);
}

interface Suite {
  readonly editype: string;
  readonly options?: TreeFromGrammarOptions;
  readonly fill?: (tree: Node) => Node;
  /** False when `fill` sets no trailer counts. */
  readonly counts?: false;
}

const SUITES: readonly Suite[] = [
  { editype: 'csv' },
  { editype: 'edifact', options: { records: edifactRecords }, fill: fillEdifactCounts },
  // Fixed-width values are padded, so edge spaces would read back as padding.
  { editype: 'fixed', options: { edgeSpaces: false, signed: false } },
  // WP-704 AC6: IDoc segments are fixed-width records behind a control record.
  { editype: 'idoc', options: { records: idocRecords, edgeSpaces: false, signed: false } },
  { editype: 'json' },
  // WP-702 AC6.
  { editype: 'tradacoms', options: { records: tradacomsRecords }, fill: fillTradacomsCounts },
  { editype: 'x12', options: { records: x12Records }, fill: fillX12Counts },
  { editype: 'xml' },
  // WP-705 AC2: as for CSV, a cell cannot escape the component separator `|`, and column 1 holds
  // the record id.
  {
    editype: 'xlsx',
    options: { alphabet: PRINTABLE_ASCII.replace('|', '') },
    fill: withRecordIds,
    counts: false,
  },
];

/** Sets each record's `recordType` (the record id column) to its record id. */
function withRecordIds(node: Node): Node {
  if (node.c === undefined) node.f.recordType = node.rec;
  for (const child of node.c ?? []) withRecordIds(child);
  return node;
}

describe('WP-112 property round trip per sample grammar', () => {
  for (const suite of SUITES) {
    const grammar = sampleGrammar(suite.editype);
    const trees = treeFromGrammar(grammar, { codeLists, ...suite.options }).map((tree) =>
      (suite.fill ?? ((t: Node) => t))(asNode(tree)),
    );
    it(
      `REQ-GRM-006 AC2 ${suite.editype} sample grammar: serialize, parse and serialize again round-trips ${params.numRuns} generated trees`,
      async () => {
        await fc.assert(
          fc.property(trees, (tree) => roundTrip(grammar, tree)),
          params,
        );
      },
      propertyTimeout(),
    );
  }
});

/** Sets every trailer count (UNT 0074, SE01, GE01, IEA01, MTR, END) to 0. */
function withWrongCounts(node: Node): Node {
  const counts: Record<string, string> = {
    UNT: '0074',
    SE: 'SE01',
    GE: 'GE01',
    IEA: 'IEA01',
    MTR: 'segmentCount',
    END: 'messageCount',
  };
  const key = counts[node.rec];
  if (key !== undefined) node.f[key] = '0';
  for (const child of node.c ?? []) withWrongCounts(child);
  return node;
}

describe('WP-112 serialization fills counts', () => {
  for (const suite of SUITES.filter((s) => s.fill !== undefined && s.counts !== false)) {
    const grammar = sampleGrammar(suite.editype);
    const fill = suite.fill as (tree: Node) => Node;
    it(
      `REQ-GRM-010 ${suite.editype}: trees with wrong trailer counts are written with the right ones`,
      async () => {
        await fc.assert(
          fc.property(treeFromGrammar(grammar, { codeLists, ...suite.options }), (generated) => {
            const expected = fill(asNode(generated));
            const tree = withWrongCounts(structuredClone(expected));
            const bytes = registry.get(suite.editype).write(tree, grammar).bytes;
            const parsed = parseDocument(bytes, grammar, options);
            expectNoErrors(parsed.issues, 'parse');
            if (!treeEquals(parsed.tree, expected)) expect(parsed.tree).toEqual(expected);
          }),
          { ...params, numRuns: Math.min(params.numRuns, 200) },
        );
      },
      propertyTimeout(),
    );
  }
});
