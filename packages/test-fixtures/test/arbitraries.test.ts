import { readFileSync } from 'node:fs';
import { codeListLookup, type Node, treeEquals, validateTree } from '@spur/edi-core';
import {
  type EffectiveGrammar,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
} from '@spur/grammar';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  alphabetFor,
  type GeneratedNode,
  SAMPLE_CODE_LISTS,
  sampleCodeListSources,
  treeFromGrammar,
} from '../src/index.ts';

// WP-112: `treeFromGrammar` generates trees that the WP-110 validator accepts for every sample
// grammar, so the property suites in edi-core start from valid documents.
const SAMPLES: Record<string, [string, 'yaml' | 'json']> = {
  csv: ['csv/acme_order_v1.sample.yaml', 'yaml'],
  edifact: ['edifact/ORDERS_D96A.sample.yaml', 'yaml'],
  fixed: ['fixed/acme_order_v1.sample.yaml', 'yaml'],
  json: ['json/acme_order_v1.sample.json', 'json'],
  x12: ['x12/ZZ_DEMO_ORDER.sample.yaml', 'yaml'],
  xml: ['xml/acme_order_v1.sample.yaml', 'yaml'],
};

function compile(doc: GrammarDocument): EffectiveGrammar {
  return loadGrammar(`${doc.editype}/${doc.messageType}@1`, grammarSource([doc])).compiled;
}

function sample(editype: string): GrammarDocument {
  const [file, format] = SAMPLES[editype] as [string, 'yaml' | 'json'];
  const url = new URL(`../../grammar-packs/samples/${file}`, import.meta.url);
  return parseGrammar(readFileSync(url, 'utf8'), format);
}

/** Every field value string in a tree. */
function values(node: GeneratedNode): string[] {
  const own = Object.values(node.f).flatMap((v) =>
    typeof v === 'string' ? [v] : Array.isArray(v) ? v : Object.values(v),
  );
  return [...own, ...(node.c ?? []).flatMap(values)];
}

const codeLists = codeListLookup(sampleCodeListSources());

/** Field-level issues only: envelope header values are not generated meaningfully. */
const issuesOf = (tree: GeneratedNode, grammar: EffectiveGrammar, skip: Set<string>) =>
  validateTree(tree as Node, grammar, { codeLists, mode: 'serialize' }).filter(
    (issue) => !skip.has(issue.recordId ?? ''),
  );

describe('WP-112 treeFromGrammar', () => {
  for (const editype of Object.keys(SAMPLES)) {
    it(`REQ-GRM-006 generates trees the WP-110 validator accepts for the ${editype} sample grammar`, async () => {
      const grammar = compile(sample(editype));
      // The X12 envelope header (ISA, GS) has fixed-width rules the suites supply; see Q-216.
      const skip = new Set(editype === 'x12' ? ['ISA', 'GS'] : []);
      await fc.assert(
        fc.property(treeFromGrammar(grammar, { codeLists: SAMPLE_CODE_LISTS }), (tree) => {
          expect(tree.rec).toBe(grammar.grammar.messageType);
          expect(issuesOf(tree, grammar, skip)).toEqual([]);
        }),
        { numRuns: 200 },
      );
    });
  }

  it('REQ-GRM-006 respects structure min and max with repeats capped', async () => {
    const grammar = compile(sample('fixed'));
    await fc.assert(
      fc.property(treeFromGrammar(grammar, { maxRepeats: 2 }), (tree) => {
        const recs = (tree.c ?? []).map((n) => n.rec);
        expect(recs.filter((r) => r === 'HDR')).toHaveLength(1);
        const lines = recs.filter((r) => r === 'LINES').length;
        expect(lines).toBeGreaterThanOrEqual(1);
        expect(lines).toBeLessThanOrEqual(3);
      }),
      { numRuns: 100 },
    );
  });

  it('REQ-GRM-006 takes record fields from the records option and code values from the fixture', async () => {
    const grammar = compile(sample('edifact'));
    const unh = {
      '0062': 'REF',
      S009: { '0065': 'ORDERS', '0052': 'D', '0054': '96A', '0051': 'UN' },
    };
    const arb = treeFromGrammar(grammar, {
      codeLists: { edifact_3035: ['BY'] },
      records: { UNH: fc.constant(unh) },
    });
    await fc.assert(
      fc.property(arb, (tree) => {
        expect(tree.c?.[0]).toEqual({ rec: 'UNH', f: unh });
        for (const nad of (tree.c ?? []).flatMap((n) => n.c ?? []).filter((n) => n.rec === 'NAD')) {
          expect(nad.f['3035']).toBe('BY');
        }
      }),
      { numRuns: 100 },
    );
  });

  it('REQ-GRM-007 draws text from the charset, separators included, and edge spaces only when allowed', async () => {
    const csv = compile(sample('csv'));
    expect(alphabetFor(csv)).toContain('€');
    expect(alphabetFor(csv)).toContain(',');
    expect(alphabetFor(csv)).toContain('"');
    const latin1 = compile(sample('fixed'));
    expect(alphabetFor(latin1)).toContain('ß');
    expect(alphabetFor(latin1)).not.toContain('€');
    const unoa = compile({ ...sample('edifact'), syntax: { charset: 'UNOA' } });
    expect(alphabetFor(unoa)).not.toMatch(/[a-z]/);
    expect(alphabetFor(compile(sample('x12')))).not.toContain('é');
    const fixed = compile(sample('fixed'));
    await fc.assert(
      fc.property(treeFromGrammar(fixed, { edgeSpaces: false }), (tree) => {
        const hdr = tree.c?.find((n) => n.rec === 'HDR');
        const value = String(hdr?.f.orderNumber);
        expect(value).toBe(value.trim());
      }),
      { numRuns: 100 },
    );
  });

  it('REQ-GRM-006 leaves out separators the syntax cannot escape (X12 values, CSV components)', async () => {
    const x12 = compile(sample('x12'));
    await fc.assert(
      fc.property(treeFromGrammar(x12, { alphabet: '*~:^ab' }), (tree) => {
        expect(values(tree).join('')).not.toMatch(/[*~:^]/);
      }),
      { numRuns: 50 },
    );
    const csv = compile(sample('csv'));
    await fc.assert(
      fc.property(treeFromGrammar(csv, { alphabet: '|ab' }), (tree) => {
        const hdr = tree.c?.[0]?.c?.[0];
        expect(JSON.stringify(hdr?.f.buyer ?? {})).not.toContain('|');
      }),
      { numRuns: 50 },
    );
  });

  it('REQ-GRM-006 generates repeatable fields as lists and decimals in canonical form', async () => {
    const grammar = compile({
      grammar: 1,
      editype: 'json',
      messageType: 'probe',
      version: 1,
      extends: null,
      syntax: {},
      structure: [{ record: 'R', min: 1, max: 1 }],
      records: {
        R: {
          fields: [
            { id: 'refs', type: 'AN', max: 5, repeat: 4, req: true },
            { id: 'fixed2', type: 'R', max: 8, decimals: 2, req: true },
            { id: 'free', type: 'R', max: 8, req: true },
            { id: 'whole', type: 'R', max: 8, decimals: 0, req: true },
            { id: 'letters', type: 'A', max: 4, req: true },
            { id: 'stamp', type: 'TM', req: true },
            { id: 'day', type: 'DT', req: true },
            { id: 'code', type: 'ID', min: 2, max: 2, req: true },
            { id: 'one', type: 'AN', max: 1, req: true },
          ],
        },
      },
    });
    await fc.assert(
      fc.property(treeFromGrammar(grammar), (tree) => {
        const f = tree.c?.[0]?.f ?? {};
        expect(Array.isArray(f.refs)).toBe(true);
        expect(f.fixed2).toMatch(/^-?(0|[1-9]\d*)\.\d{2}$/);
        expect(f.free).toMatch(/^-?(0|[1-9]\d*)(\.\d*[1-9])?$/);
        expect(f.whole).toMatch(/^-?[1-9]\d*$/);
        expect(f.letters).not.toMatch(/\d/);
        expect(f.stamp).toMatch(/^([01]\d|2[0-3])[0-5]\d$/);
        expect(f.day).toMatch(/^(19[5-9]\d|20\d\d)(0[1-9]|1[0-2])(0[1-9]|1\d|2[0-8])$/);
        expect(f.code).toMatch(/^[A-Z0-9]{2}$/);
        expect(String(f.one)).toHaveLength(1);
        expect(issuesOf(tree, grammar, new Set())).toEqual([]);
      }),
      { numRuns: 200 },
    );
  });

  it('REQ-GRM-006 signs some numbers unless told not to, and never signs zero', async () => {
    const grammar = compile(sample('json'));
    const quantities = (trees: GeneratedNode[]) =>
      trees.flatMap((t) => (t.c ?? []).flatMap((n) => n.c ?? [])).map((n) => String(n.f.quantity));
    const signed = quantities(await fc.sample(treeFromGrammar(grammar), { numRuns: 200, seed: 3 }));
    expect(signed.some((q) => q.startsWith('-'))).toBe(true);
    expect(signed.filter((q) => /^-0(\.0*)?$/.test(q))).toEqual([]);
    const unsigned = quantities(
      await fc.sample(treeFromGrammar(grammar, { signed: false }), { numRuns: 200, seed: 3 }),
    );
    expect(unsigned.some((q) => q.startsWith('-'))).toBe(false);
  });

  it('REQ-GRM-007 adds tab, line feed and carriage return to JSON and XML text only', () => {
    for (const editype of ['json', 'xml'])
      expect(alphabetFor(compile(sample(editype)))).toContain('\r');
    for (const editype of ['csv', 'edifact', 'fixed', 'x12']) {
      expect(alphabetFor(compile(sample(editype)))).not.toMatch(/[\t\n\r]/);
    }
  });

  it('REQ-GRM-006 replays the same trees for the same seed', async () => {
    const grammar = compile(sample('csv'));
    const a = await fc.sample(treeFromGrammar(grammar), { numRuns: 5, seed: 42 });
    const b = await fc.sample(treeFromGrammar(grammar), { numRuns: 5, seed: 42 });
    a.forEach((tree, i) => {
      expect(treeEquals(tree as Node, b[i] as Node)).toBe(true);
    });
  });
});
