import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  type GrammarDocument,
  grammarSource,
  MAX_OVERLAY_DEPTH,
  parseGrammar,
  resolveGrammar,
} from '../src/index.ts';
import { file, sampleFiles } from './load.ts';

const orders = (): GrammarDocument =>
  parseGrammar(file(sampleFiles, 'ORDERS_D96A.sample.yaml'), 'yaml');

const base: GrammarDocument = {
  grammar: 1,
  editype: 'edifact',
  messageType: 'BASE',
  version: 1,
  title: 'Base',
  description: 'Base description.',
  syntax: {
    charset: 'UNOC',
    separators: { segment: "'", element: '+', component: ':' },
    decimalMark: '.',
    strictness: { unknownRecord: 'error', length: 'error', mandatory: 'error', codes: 'warn' },
  },
  envelope: { kind: 'edifact', documentStart: 'AAA', documentEnd: 'ZZZ' },
  structure: [
    { record: 'AAA', min: 1, max: 1 },
    { group: 'G1', title: 'Group', max: 5, children: [{ record: 'BBB', min: 1 }] },
    { record: 'ZZZ', min: 1, max: 1 },
  ],
  records: {
    AAA: { title: 'A', fields: [{ id: '1', type: 'AN', max: 3, title: 'One' }] },
    BBB: {
      title: 'B',
      description: 'Bee.',
      fields: [
        { id: '2', type: 'AN', max: 3, title: 'Two', description: 'Second.' },
        { id: 'C1', title: 'Comp', composite: [{ id: '3', type: 'N', title: 'Three' }] },
      ],
    },
    ZZZ: { fields: [{ id: '9', type: 'N' }] },
  },
};

const overlay = (doc: Partial<GrammarDocument>): GrammarDocument => ({
  grammar: 1,
  editype: 'edifact',
  messageType: 'PARTNER',
  version: 1,
  extends: 'edifact/BASE@1',
  ...doc,
});

const resolveOver = (doc: Partial<GrammarDocument>) =>
  resolveGrammar('edifact/PARTNER@1', grammarSource([base, overlay(doc)]));

const failure = (fn: () => unknown): SpurError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
};

describe('resolveGrammar overlay merge (AC1)', () => {
  it('REQ-GRM-002 an overlay changing one syntax key keeps the others', () => {
    const { grammar } = resolveOver({ syntax: { decimalMark: ',' } });
    expect(grammar.syntax).toEqual({ ...base.syntax, decimalMark: ',' });
  });

  it('REQ-GRM-002 Q-034 an overlay setting only strictness.codes keeps the other levels', () => {
    const { grammar } = resolveOver({
      syntax: { strictness: { codes: 'error' }, separators: { release: '?' } },
    });
    expect(grammar.syntax?.strictness).toEqual({
      unknownRecord: 'error',
      length: 'error',
      mandatory: 'error',
      codes: 'error',
    });
    expect(grammar.syntax?.separators).toEqual({
      segment: "'",
      element: '+',
      component: ':',
      release: '?',
    });
  });

  it('REQ-GRM-002 an overlay record replaces the base record with the same id', () => {
    const { grammar } = resolveOver({ records: { AAA: { fields: [{ id: 'X', type: 'N' }] } } });
    expect(grammar.records?.AAA).toEqual({ fields: [{ id: 'X', type: 'N' }] });
    expect(grammar.records?.BBB).toEqual(base.records?.BBB);
  });

  it('REQ-GRM-002 an overlay record with a new id is added', () => {
    const { grammar } = resolveOver({
      structure: [{ record: 'AAA', min: 1 }, { record: 'NEW' }],
      records: { NEW: { fields: [{ id: '1', type: 'AN' }] } },
    });
    expect(grammar.records?.NEW).toEqual({ fields: [{ id: '1', type: 'AN' }] });
  });

  it('REQ-GRM-002 an overlay structure replaces the base structure whole', () => {
    const structure = [{ record: 'AAA', min: 1, max: 1 }];
    const { grammar } = resolveOver({ structure });
    expect(grammar.structure).toEqual(structure);
  });

  it('REQ-GRM-017 a documentation-only overlay record keeps the base fields', () => {
    const { grammar } = resolveOver({
      records: { BBB: { description: 'Partner bee.', notes: 'Partner note.' } },
    });
    expect(grammar.records?.BBB).toEqual({
      ...base.records?.BBB,
      description: 'Partner bee.',
      notes: 'Partner note.',
    });
  });

  it('REQ-GRM-017 SPEC-Q-110 restated fields with new documentation merge by field id', () => {
    const fields = structuredClone(base.records?.BBB?.fields ?? []);
    const [two, comp] = fields;
    Object.assign(two ?? {}, { notes: 'Two note.', description: undefined });
    Object.assign(comp?.composite?.[0] ?? {}, { example: '7' });
    const { grammar } = resolveOver({ records: { BBB: { fields } } });
    const merged = grammar.records?.BBB?.fields ?? [];
    expect(merged[0]).toMatchObject({ title: 'Two', description: 'Second.', notes: 'Two note.' });
    expect(merged[1]?.composite?.[0]).toEqual({ id: '3', type: 'N', title: 'Three', example: '7' });
  });

  it('REQ-GRM-002 restated fields that change a non-documentation property replace', () => {
    const fields = structuredClone(base.records?.BBB?.fields ?? []);
    Object.assign(fields[0] ?? {}, { max: 9, title: undefined, description: undefined });
    const { grammar } = resolveOver({ records: { BBB: { fields } } });
    expect(grammar.records?.BBB).toEqual({ fields });
  });

  it('REQ-GRM-002 Q-034 an overlay envelope replaces the base envelope whole', () => {
    const envelope = { kind: 'x12', documentStart: 'ST', documentEnd: 'SE' } as const;
    const { grammar } = resolveOver({ envelope });
    expect(grammar.envelope).toEqual(envelope);
  });

  it('REQ-GRM-002 Q-034 grammar documentation properties replace one by one', () => {
    const { grammar } = resolveOver({ title: 'Partner', notes: 'Hi.' });
    expect(grammar).toMatchObject({ title: 'Partner', description: 'Base description.' });
    expect(grammar).toMatchObject({ notes: 'Hi.', extends: null, messageType: 'PARTNER' });
  });

  it('REQ-GRM-002 a fixed recordId on a documentation-only overlay record replaces', () => {
    const { grammar } = resolveOver({ records: { AAA: { recordId: 'A1' } } });
    expect(grammar.records?.AAA?.recordId).toBe('A1');
  });

  it('REQ-GRM-002 a base grammar resolves to itself', () => {
    const resolved = resolveGrammar(
      { editype: 'edifact', messageType: 'BASE' },
      grammarSource([base]),
    );
    expect(resolved.grammar).toEqual({ ...base, extends: null });
    expect(resolved.layers).toEqual(['edifact/BASE@1']);
  });
});

describe('resolveGrammar chains (AC2)', () => {
  const editypeOverlay = overlay({
    messageType: 'BASE',
    version: 2,
    syntax: { decimalMark: ',' },
  });
  const partner = overlay({ extends: 'edifact/BASE', syntax: { charset: 'UNOA' } });

  it('REQ-GRM-002 a three-level chain resolves, a versionless ref picking the highest version', () => {
    const source = grammarSource([base, editypeOverlay, partner]);
    const resolved = resolveGrammar('edifact/PARTNER', source);
    expect(resolved.layers).toEqual(['edifact/BASE@1', 'edifact/BASE@2', 'edifact/PARTNER@1']);
    expect(resolved.grammar.syntax).toMatchObject({ charset: 'UNOA', decimalMark: ',' });
  });

  it('REQ-GRM-002 REQ-CON-004 a cycle fails with GRAMMAR_INVALID naming the ref', () => {
    const a = overlay({ messageType: 'A', extends: 'edifact/B@1' });
    const b = overlay({ messageType: 'B', extends: 'edifact/A@1' });
    const error = failure(() => resolveGrammar('edifact/A@1', grammarSource([a, b])));
    expect(error.code).toBe('GRAMMAR_INVALID');
    expect(error.message).toContain('edifact/A@1');
    expect(error.details).toEqual({ ref: 'edifact/A@1' });
  });

  it('REQ-GRM-002 REQ-CON-004 a missing base fails with GRAMMAR_INVALID naming the ref', () => {
    const error = failure(() =>
      resolveGrammar('edifact/PARTNER@1', grammarSource([overlay({ extends: 'edifact/GONE@4' })])),
    );
    expect(error.code).toBe('GRAMMAR_INVALID');
    expect(error.message).toBe('Grammar edifact/GONE@4 not found (extended by edifact/PARTNER@1)');
    expect(error.details).toEqual({ ref: 'edifact/GONE@4' });
  });

  it('REQ-CON-004 a missing requested grammar fails with GRAMMAR_INVALID', () => {
    const error = failure(() => resolveGrammar('csv/NONE', grammarSource([])));
    expect(error.message).toBe('Grammar csv/NONE not found');
  });

  it('REQ-CON-004 a malformed ref fails with GRAMMAR_INVALID', () => {
    const error = failure(() => resolveGrammar('nope' as never, grammarSource([base])));
    expect(error).toMatchObject({ code: 'GRAMMAR_INVALID', details: { ref: 'nope' } });
  });

  it('REQ-CON-004 a source returning the wrong grammar fails', () => {
    const error = failure(() => resolveGrammar('edifact/BASE@7', () => base));
    expect(error.message).toBe('Grammar source returned edifact/BASE@1 for edifact/BASE@7');
  });

  it('REQ-GRM-002 an overlay of another editype fails', () => {
    const odd = overlay({ editype: 'x12', extends: 'edifact/BASE@1' });
    const error = failure(() => resolveGrammar('x12/PARTNER@1', grammarSource([base, odd])));
    expect(error.message).toContain('another editype');
  });

  it('REQ-GRM-002 chains deeper than MAX_OVERLAY_DEPTH fail', () => {
    const docs = [base];
    for (let i = 1; i <= MAX_OVERLAY_DEPTH; i++) {
      docs.push(
        overlay({
          messageType: `L${i}`,
          extends: i === 1 ? 'edifact/BASE@1' : `edifact/L${i - 1}@1`,
        }),
      );
    }
    const error = failure(() =>
      resolveGrammar(`edifact/L${MAX_OVERLAY_DEPTH}@1`, grammarSource(docs)),
    );
    expect(error.message).toContain('deeper than');
  });

  it('REQ-GRM-002 an invalid effective grammar fails validation', () => {
    const error = failure(() => resolveOver({ structure: [{ record: 'MISSING' }] }));
    expect(error.code).toBe('GRAMMAR_INVALID');
  });
});

describe('documentation provenance (AC3)', () => {
  it('REQ-GRM-017 a partner note on BGM/1004 reports the overlay layer, other docs the base', () => {
    const doc = orders();
    const fields = structuredClone(doc.records?.BGM?.fields ?? []);
    const target = fields.find((f) => f.id === '1004');
    if (target === undefined) throw new Error('sample lacks BGM/1004');
    target.notes = 'ACME: always PO- followed by digits.';
    const partner: GrammarDocument = {
      grammar: 1,
      editype: 'edifact',
      messageType: 'ORDERS_D96A_ACME',
      version: 1,
      extends: 'edifact/ORDERS_D96A@1',
      records: { BGM: { fields } },
    };
    const resolved = resolveGrammar('edifact/ORDERS_D96A_ACME@1', grammarSource([doc, partner]));
    const bgm1004 = resolved.provenance.get('field:BGM/1004');
    expect(bgm1004?.notes).toBe('edifact/ORDERS_D96A_ACME@1');
    expect(bgm1004?.title).toBe('edifact/ORDERS_D96A@1');
    expect(resolved.provenance.get('record:BGM')?.title).toBe('edifact/ORDERS_D96A@1');
    expect(resolved.grammar.records?.BGM?.fields?.find((f) => f.id === '1004')?.notes).toBe(
      target.notes,
    );
  });

  it('REQ-GRM-017 provenance covers grammar, structure, records and sub-fields', () => {
    const { provenance } = resolveOver({
      title: 'P',
      structure: [
        { record: 'AAA', min: 1, title: 'First' },
        { record: 'AAA', title: 'Again' },
        { group: 'G1', title: 'G', children: [{ record: 'BBB', notes: 'inner' }] },
      ],
      records: { AAA: { fields: [{ id: '1', type: 'AN', title: 'Replaced' }] } },
    });
    expect(provenance.get('grammar')).toEqual({
      title: 'edifact/PARTNER@1',
      description: 'edifact/BASE@1',
    });
    expect(provenance.get('structure:AAA')).toEqual({ title: 'edifact/PARTNER@1' });
    expect(provenance.get('structure:AAA[2]')).toEqual({ title: 'edifact/PARTNER@1' });
    expect(provenance.get('structure:G1/BBB')).toEqual({ notes: 'edifact/PARTNER@1' });
    expect(provenance.get('record:AAA')).toBeUndefined();
    expect(provenance.get('field:AAA/1')).toEqual({ title: 'edifact/PARTNER@1' });
    expect(provenance.get('field:BBB/C1.3')).toEqual({ title: 'edifact/BASE@1' });
  });
});
