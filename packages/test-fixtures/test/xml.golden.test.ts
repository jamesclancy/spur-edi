import { readFileSync } from 'node:fs';
import {
  CodecRegistry,
  createXmlCodec,
  hasErrors,
  parseDocument,
  serializeDocument,
  treeEquals,
  xmlCodec,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { expect } from 'vitest';
import { runGoldenCases } from '../src/index.ts';
import { checkedIssues, validateFields } from './pipeline.ts';

// Golden suite for the XML codec (WP-107, section 17 Golden). The grammar is the ACME XML order
// sample (WP-006) itself, with prefixed ids as decided in Q-166 (WP-115 AC6).
const grammar = loadGrammar(
  'xml/acme_order_v1@1',
  grammarSource([
    parseGrammar(
      readFileSync(
        new URL('../../grammar-packs/samples/xml/acme_order_v1.sample.yaml', import.meta.url),
        'utf8',
      ),
      'yaml',
    ),
  ]),
).compiled;
const compact = new CodecRegistry().register(xmlCodec);
const pretty = new CodecRegistry().register(createXmlCodec({ pretty: true }));

/** Cases whose input is already canonical (compact writer output): byte-equal (REQ-GRM-006). */
const CANONICAL = new Set(['order-canonical', 'order-unicode']);

runGoldenCases('xml', (input, goldenCase) => {
  // Cases named `*-pretty-*` are written pretty, the others compact (AC3).
  const registry = goldenCase.name.includes('pretty') ? pretty : compact;
  const parsed = parseDocument(input, grammar, { registry, validateFields });
  const written = serializeDocument(parsed.tree, grammar, { registry });
  if (!hasErrors(parsed.issues)) {
    // AC7: semantically equal after parse and serialize; byte-equal for canonical input.
    const again = parseDocument(written.bytes, grammar, { registry, validateFields });
    expect(again.issues).toEqual([]);
    expect(treeEquals(again.tree, parsed.tree)).toBe(true);
  }
  if (CANONICAL.has(goldenCase.name)) expect(Buffer.from(written.bytes).equals(input)).toBe(true);
  return {
    tree: parsed.tree,
    output: written.bytes,
    issues: checkedIssues([...parsed.issues, ...written.issues]),
  };
});
