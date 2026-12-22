import { readFileSync } from 'node:fs';
import {
  edifactHeaderFrom,
  hasErrors,
  parseEdifactInterchange,
  treeEquals,
  writeEdifactInterchange,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { expect, it } from 'vitest';
import { listGoldenCases, runGoldenCases } from '../src/index.ts';
import { checkedIssues, validateFields } from './pipeline.ts';

// Golden suite for the EDIFACT codec (WP-108, section 17 Golden), on the ORDERS D.96A sample
// grammar (WP-006). Business content in every case is invented. Each case parses the interchange
// into one tree per message, then writes it back with the envelope header values it came with.
const sample = readFileSync(
  new URL('../../grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml', import.meta.url),
  'utf8',
);
const grammar = loadGrammar(
  'edifact/ORDERS_D96A@1',
  grammarSource([parseGrammar(sample, 'yaml')]),
).compiled;

/** Cases whose input is already canonical, so output must be byte-equal (REQ-GRM-006). */
const CANONICAL = new Set([
  'envelope-optional-elements',
  'envelope-optional-elements-groups',
  'groups-canonical',
  'orders-default',
  'release-custom',
  'release-default',
  'syntax-v4-repetition',
  'three-orders',
  'una-custom-separators',
  'una-default',
  'unoc-latin1',
]);

runGoldenCases('edifact', (input, goldenCase) => {
  const parsed = parseEdifactInterchange(input, grammar);
  // Full parse pipeline: codec, structure and the WP-110 field validator per message (WP-112).
  const issues = [
    ...parsed.issues,
    ...parsed.documents.flatMap((d) => [
      ...d.issues,
      ...validateFields(d.tree, grammar, { mode: 'parse', positions: d.positions }),
    ]),
  ];
  const [interchange] = parsed.interchanges;
  const written =
    interchange === undefined
      ? undefined
      : writeEdifactInterchange(
          parsed.documents.map((d) => ({ tree: d.tree, grammar })),
          edifactHeaderFrom(interchange),
        );
  if (written !== undefined && !hasErrors([...issues, ...written.issues])) {
    // AC8: semantically equal after parse and serialize.
    const back = parseEdifactInterchange(written.bytes, grammar);
    expect(back.documents).toHaveLength(parsed.documents.length);
    back.documents.forEach((doc, i) => {
      expect(treeEquals(doc.tree, parsed.documents[i]?.tree ?? { rec: '', f: {} })).toBe(true);
    });
  }
  if (CANONICAL.has(goldenCase.name)) {
    // AC8: canonical input is byte-equal.
    expect(Buffer.from(written?.bytes ?? []).equals(input)).toBe(true);
  }
  return {
    tree: { interchanges: parsed.interchanges, documents: parsed.documents.map((d) => d.tree) },
    ...(written === undefined ? {} : { output: written.bytes }),
    issues: checkedIssues([...issues, ...(written?.issues ?? [])]),
  };
});

it('REQ-GRM-007 section-17 golden edifact/una-custom-separators parses the same trees as its default twin', () => {
  const byName = new Map(listGoldenCases('edifact').map((c) => [c.name, c.input]));
  const trees = (name: string) =>
    parseEdifactInterchange(byName.get(name) ?? Buffer.alloc(0), grammar).documents.map(
      (d) => d.tree,
    );
  const custom = trees('una-custom-separators');
  const plain = trees('orders-default');
  expect(custom).toHaveLength(1);
  expect(treeEquals(custom[0] ?? { rec: '', f: {} }, plain[0] ?? { rec: 'x', f: {} })).toBe(true);
});
