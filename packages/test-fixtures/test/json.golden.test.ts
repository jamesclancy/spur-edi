import { readFileSync } from 'node:fs';
import {
  CodecRegistry,
  hasErrors,
  jsonCodec,
  parseDocument,
  parseJsonSchemaless,
  serializeDocument,
  treeEquals,
  writeJsonSchemaless,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { expect } from 'vitest';
import { runGoldenCases } from '../src/index.ts';
import { checkedIssues, validateFields } from './pipeline.ts';

// Golden suite for the JSON codec (WP-106, section 17 Golden). Cases named `schemaless-*` run
// without a grammar (Q-029); the others use the ACME JSON order sample grammar (WP-006).
const sample = readFileSync(
  new URL('../../grammar-packs/samples/json/acme_order_v1.sample.json', import.meta.url),
  'utf8',
);
const grammar = loadGrammar(
  'json/acme_order_v1@1',
  grammarSource([parseGrammar(sample, 'json')]),
).compiled;
const registry = new CodecRegistry().register(jsonCodec);

/** Cases whose input is already canonical, so output must be byte-equal (REQ-GRM-006). */
const CANONICAL = new Set([
  'order-canonical',
  'order-long-numbers',
  'order-unicode',
  'schemaless-nested',
  'schemaless-top-array',
  'schemaless-scalar',
]);

const withoutBom = (input: Buffer): string => input.toString('utf8').replace(/^\uFEFF/, '');

runGoldenCases('json', (input, goldenCase) => {
  if (goldenCase.name.startsWith('schemaless-')) {
    const parsed = parseJsonSchemaless(input);
    const output = writeJsonSchemaless(parsed.tree).bytes;
    // AC2: the output is deep-equal to the input.
    expect(JSON.parse(Buffer.from(output).toString('utf8'))).toEqual(JSON.parse(withoutBom(input)));
    if (CANONICAL.has(goldenCase.name)) expect(Buffer.from(output).equals(input)).toBe(true);
    return { tree: parsed.tree, output, issues: checkedIssues(parsed.issues) };
  }
  const parsed = parseDocument(input, grammar, { registry, validateFields });
  const written = serializeDocument(parsed.tree, grammar, { registry });
  if (!hasErrors(parsed.issues)) {
    // AC5: semantically equal after parse and serialize; byte-equal for canonical input.
    expect(
      treeEquals(
        parseDocument(written.bytes, grammar, { registry, validateFields }).tree,
        parsed.tree,
      ),
    ).toBe(true);
  }
  if (CANONICAL.has(goldenCase.name)) expect(Buffer.from(written.bytes).equals(input)).toBe(true);
  return {
    tree: parsed.tree,
    output: written.bytes,
    issues: checkedIssues([...parsed.issues, ...written.issues]),
  };
});
