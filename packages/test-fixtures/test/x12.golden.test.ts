import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CodecRegistry,
  hasErrors,
  parseDocument,
  readIsa,
  serializeDocument,
  treeEquals,
  writeX12Interchange,
  X12_ENVELOPE_TAGS,
  type X12InterchangeInput,
  x12Codec,
} from '@spur/edi-core';
import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import { listGoldenCases, runGoldenCases } from '../src/index.ts';
import { checkedIssues, validateFields } from './pipeline.ts';

// Golden suite for the X12 codec (WP-109, section 17 Golden). Every case wraps the invented
// ZZ_DEMO_ORDER transaction set (segments ZHD, ZLN, ZTT) in a real X12 envelope (REQ-GRM-012).
// Cases named `write-*` hold envelope header values and documents as JSON and check the writer.
const sample = readFileSync(
  new URL('../../grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml', import.meta.url),
  'utf8',
);
const doc = parseGrammar(sample, 'yaml');
const grammar = loadGrammar('x12/ZZ_DEMO_ORDER@1', grammarSource([doc])).compiled;
const registry = new CodecRegistry().register(x12Codec);

/** Cases whose input is already canonical, so output must be byte-equal (REQ-GRM-006). */
const CANONICAL = new Set(['demo-canonical', 'demo-two-groups-three-sets', 'demo-version-00401']);

runGoldenCases('x12', (input, goldenCase) => {
  if (goldenCase.name.startsWith('write-')) {
    const header = JSON.parse(input.toString('utf8')) as X12InterchangeInput;
    const written = writeX12Interchange(header, doc);
    // AC6: what the writer produced reads back without envelope or syntax issues.
    expect(parseDocument(written.bytes, grammar, { registry, validateFields }).issues).toEqual([]);
    return { output: written.bytes, issues: checkedIssues(written.issues) };
  }
  const parsed = parseDocument(input, grammar, { registry, validateFields });
  const written = serializeDocument(parsed.tree, grammar, { registry });
  if (!hasErrors(parsed.issues)) {
    // AC7: semantically equal after parse and serialize; ISA11 and ISA16 name the separators
    // the input used, so they are compared apart from the rest (SPEC-Q-175).
    const again = parseDocument(written.bytes, grammar, { registry, validateFields });
    expect(again.issues).toEqual([]);
    expect(treeEquals(withoutSeparators(again.tree), withoutSeparators(parsed.tree))).toBe(true);
  }
  if (CANONICAL.has(goldenCase.name)) expect(Buffer.from(written.bytes).equals(input)).toBe(true);
  return {
    tree: parsed.tree,
    output: written.bytes,
    issues: checkedIssues([...parsed.issues, ...written.issues]),
  };
});

type TreeNode = Parameters<typeof treeEquals>[0];

function withoutSeparators(tree: TreeNode): TreeNode {
  const copy = structuredClone(tree);
  const isa = copy.c?.find((n) => n.rec === 'ISA');
  if (isa !== undefined) {
    delete isa.f.ISA11;
    delete isa.f.ISA16;
  }
  return copy;
}

/** Segment ids of an X12 text, split with the separators its ISA declares (`*` and `~` if none). */
function segmentIds(text: string): string[] {
  const isa = readIsa(new TextEncoder().encode(text), 0);
  const element = isa.ok ? isa.separators.element : '*';
  const segment = isa.ok ? isa.separators.segment : '~';
  return text
    .split(segment)
    .map((s) => s.replace(/^[\r\n]+/, '').split(element)[0] as string)
    .filter((id) => id !== '');
}

/** Record ids in a JSON value: every `rec` member. */
function recIds(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) recIds(item, out);
  else if (value !== null && typeof value === 'object') {
    for (const [key, member] of Object.entries(value)) {
      if (key === 'rec' && typeof member === 'string') out.push(member);
      else recIds(member, out);
    }
  }
  return out;
}

describe('x12 fixtures hold no real transaction-set content (WP-109)', () => {
  it('AC8 REQ-GRM-012 every x12 golden input and output uses envelope or invented segment ids only', () => {
    const invented = new Set(
      Object.keys(doc.records ?? {}).filter((id) => !X12_ENVELOPE_TAGS.has(id)),
    );
    expect([...invented].sort()).toEqual(['ZHD', 'ZLN', 'ZTT']);
    const allowed = new Set([...X12_ENVELOPE_TAGS, ...invented]);
    const groups = new Set(['TRANSACTION_SET', 'ZLN_LOOP', 'FUNCTIONAL_GROUP', doc.messageType]);
    const cases = listGoldenCases('x12');
    expect(cases.length).toBeGreaterThanOrEqual(10);
    for (const goldenCase of cases) {
      for (const file of readdirSync(goldenCase.dir)) {
        const text = readFileSync(join(goldenCase.dir, file), 'utf8');
        const ids = file.endsWith('.x12')
          ? segmentIds(text)
          : recIds(JSON.parse(text)).filter((id) => !groups.has(id));
        const foreign = ids.filter((id) => !allowed.has(id));
        expect(foreign, `${goldenCase.name}/${file}`).toEqual([]);
      }
    }
  });
});
