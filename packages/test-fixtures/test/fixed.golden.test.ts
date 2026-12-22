import { readFileSync } from 'node:fs';
import {
  CodecRegistry,
  fixedCodec,
  hasErrors,
  parseDocument,
  parseTree,
  serializeDocument,
  treeEquals,
} from '@spur/edi-core';
import { type GrammarDocument, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { expect } from 'vitest';
import { runGoldenCases } from '../src/index.ts';
import { checkedIssues, validateFields } from './pipeline.ts';

// Golden suite for the fixed-width codec (WP-105, section 17 Golden), on the ACME fixed-width
// order sample grammar (WP-006, ISO-8859-1). Cases named `write-*` hold a tree as input and check
// the serializer; the others are fixed-width files that are parsed and written back.
const sample = parseGrammar(
  readFileSync(
    new URL('../../grammar-packs/samples/fixed/acme_order_v1.sample.yaml', import.meta.url),
    'utf8',
  ),
  'yaml',
);
const load = (doc: GrammarDocument) =>
  loadGrammar('fixed/acme_order_v1@1', grammarSource([doc])).compiled;
const grammar = load(sample);
/** `strictness.length: warn`, for the AC3 warning case. */
const lengthWarn = load({
  ...sample,
  syntax: { ...sample.syntax, strictness: { ...sample.syntax?.strictness, length: 'warn' } },
});
const registry = new CodecRegistry().register(fixedCodec);

/** Cases whose input is already canonical, so output must be byte-equal (REQ-GRM-006). */
const CANONICAL = new Set([
  'order-canonical',
  'order-padding-alignment',
  'order-iso-8859-1',
  'order-unknown-record',
]);

runGoldenCases('fixed', (input, goldenCase) => {
  if (goldenCase.name.startsWith('write-')) {
    const tree = parseTree(JSON.parse(input.toString('utf8')));
    const written = serializeDocument(tree, grammar, { registry });
    return { output: written.bytes, issues: checkedIssues(written.issues) };
  }
  const g = goldenCase.name.endsWith('-warn') ? lengthWarn : grammar;
  const parsed = parseDocument(input, g, { registry, validateFields });
  const written = serializeDocument(parsed.tree, g, { registry });
  if (!hasErrors(parsed.issues)) {
    // AC5: semantically equal after parse and serialize; byte-equal for canonical input.
    expect(
      treeEquals(parseDocument(written.bytes, g, { registry, validateFields }).tree, parsed.tree),
    ).toBe(true);
  }
  if (CANONICAL.has(goldenCase.name)) expect(Buffer.from(written.bytes).equals(input)).toBe(true);
  return {
    tree: parsed.tree,
    output: written.bytes,
    issues: checkedIssues([...parsed.issues, ...written.issues]),
  };
});
