import { readFileSync } from 'node:fs';
import {
  CodecRegistry,
  hasErrors,
  parseDocument,
  serializeDocument,
  TRADACOMS_ENVELOPE_TAGS,
  tradacomsCodec,
  treeEquals,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { listGoldenCases, runGoldenCases } from '../src/index.ts';
import { checkedIssues, validateFields } from './pipeline.ts';

// Golden suite for the TRADACOMS codec (WP-702, section 17 Golden). Every case wraps the invented
// ZZDEMO message type (segments ZHD, ZLN) in a real TRADACOMS envelope (Q-740).
const sample = readFileSync(
  new URL('../../grammar-packs/samples/tradacoms/ZZDEMO_1.sample.yaml', import.meta.url),
  'utf8',
);
const doc = parseGrammar(sample, 'yaml');
const grammar = loadGrammar('tradacoms/ZZDEMO_1@1', grammarSource([doc])).compiled;
const registry = new CodecRegistry().register(tradacomsCodec);

/** Cases whose input is already canonical, so output must be byte-equal (REQ-GRM-006). */
const CANONICAL = new Set(['canonical', 'release-characters']);

runGoldenCases('tradacoms', (input, goldenCase) => {
  const parsed = parseDocument(input, grammar, { registry, validateFields });
  const written = serializeDocument(parsed.tree, grammar, { registry });
  if (!hasErrors(parsed.issues)) {
    // AC1: non-canonical input reads back as a semantically equal tree.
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

describe('tradacoms fixtures hold no real message content (WP-702)', () => {
  it('Q-740 every tradacoms golden input uses envelope or invented segment tags only', () => {
    const allowed = new Set([...TRADACOMS_ENVELOPE_TAGS, 'ZHD', 'ZLN']);
    const cases = listGoldenCases('tradacoms');
    expect(cases.length).toBeGreaterThanOrEqual(8);
    for (const goldenCase of cases) {
      const tags = goldenCase.input
        .toString('latin1')
        .split(/(?<!\?)'\r?\n?/)
        .filter((s) => s !== '')
        .map((s) => s.slice(0, 3));
      expect(
        tags.filter((t) => !allowed.has(t)),
        goldenCase.name,
      ).toEqual([]);
    }
  });
});
