import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';
import {
  type GrammarDocument,
  type GrammarIssue,
  parseGrammar,
  validateGrammar,
  validateGrammarSchema,
} from '../src/index.ts';
import { docsOnlyOverlay, minimalBase, validGrammars } from './fixtures/valid/grammars.ts';
import { file, validFiles } from './load.ts';

function issuesOf(run: () => unknown): GrammarIssue[] {
  try {
    run();
  } catch (error) {
    if (!isSpurError(error)) throw error;
    return (error.details as { issues: GrammarIssue[] }).issues;
  }
  throw new Error('expected a SpurError');
}

const clone = <T>(value: T): T => structuredClone(value);

describe('valid grammars', () => {
  it.each(Object.entries(validGrammars))('REQ-GRM-001 accepts valid fixture %s', (_, doc) => {
    expect(validateGrammar(doc)).toEqual(doc);
  });

  it('REQ-GRM-001 section 9 ORDERS_D96A example validates against grammar.v1.json unchanged', () => {
    const text = file(validFiles, 'orders-section9.yaml');
    const doc = validateGrammarSchema(parseYaml(text));
    expect(doc.messageType).toBe('ORDERS_D96A');
    expect(doc.records?.BGM?.fields?.[0]).toMatchObject({ id: 'C002' });
  });

  it('REQ-GRM-001 parseGrammar flags the records the section 9 example leaves out (SPEC-Q-018)', () => {
    const issues = issuesOf(() => parseGrammar(file(validFiles, 'orders-section9.yaml'), 'yaml'));
    expect(issues).toContainEqual(
      expect.objectContaining({ path: '/structure/0/record', keyword: 'recordExists' }),
    );
    expect(issues.map((i) => i.path)).not.toContain('/structure/1/record');
  });

  it('REQ-GRM-001 reads the same grammar from YAML and JSON into equal documents', () => {
    const yaml = file(validFiles, 'orders-section9.yaml');
    const json = file(validFiles, 'orders-section9.json');
    expect(validateGrammarSchema(JSON.parse(json))).toEqual(validateGrammarSchema(parseYaml(yaml)));
    for (const doc of Object.values(validGrammars)) {
      expect(parseGrammar(stringify(doc), 'yaml')).toEqual(
        parseGrammar(JSON.stringify(doc), 'json'),
      );
    }
  });
});

describe('overlays', () => {
  it('REQ-GRM-002 REQ-GRM-017 accepts an overlay that only adds description and notes', () => {
    expect(parseGrammar(JSON.stringify(docsOnlyOverlay), 'json')).toEqual(docsOnlyOverlay);
  });

  it('REQ-GRM-002 accepts string refs with and without a version', () => {
    for (const ref of ['edifact/ORDERS_D96A', 'x12/ZZ_DEMO_ORDER@12']) {
      expect(validateGrammar({ ...docsOnlyOverlay, extends: ref }).extends).toBe(ref);
    }
  });

  it('REQ-GRM-002 rejects a grammar without extends that omits structure', () => {
    const { structure: _, ...noStructure } = clone(minimalBase);
    expect(issuesOf(() => validateGrammar(noStructure))).toContainEqual(
      expect.objectContaining({ path: '/structure', keyword: 'required' }),
    );
    expect(issuesOf(() => validateGrammar({ ...noStructure, extends: null }))).toContainEqual(
      expect.objectContaining({ path: '/structure', keyword: 'required' }),
    );
  });

  it('REQ-GRM-017 lets overlay records carry documentation only, but not unknown keys', () => {
    const overlay = clone(docsOnlyOverlay);
    (overlay.records as Record<string, unknown>).BGM = { description: 'x', segment: 'BGM' };
    expect(issuesOf(() => validateGrammar(overlay))).toContainEqual(
      expect.objectContaining({ path: '/records/BGM/segment', keyword: 'additionalProperties' }),
    );
  });

  it('REQ-GRM-002 skips the structure-records cross-check for overlays', () => {
    const overlay = { ...docsOnlyOverlay, structure: [{ record: 'NEW', min: 1 }] };
    expect(validateGrammar(overlay).structure).toEqual([{ record: 'NEW', min: 1 }]);
  });
});

describe('documentation properties', () => {
  const withDescription = (length: number): GrammarDocument => ({
    ...clone(minimalBase),
    description: 'd'.repeat(length),
  });

  it('REQ-GRM-015 accepts a description of 4000 chars', () => {
    expect(validateGrammar(withDescription(4000)).description).toHaveLength(4000);
  });

  it('REQ-GRM-015 rejects description over 4000 chars', () => {
    expect(issuesOf(() => validateGrammar(withDescription(4001)))).toContainEqual(
      expect.objectContaining({ path: '/description', keyword: 'maxLength' }),
    );
  });

  it('REQ-GRM-015 counts characters, not UTF-16 code units', () => {
    const doc = { ...clone(minimalBase), description: '\u{1F600}'.repeat(4000) };
    expect(validateGrammar(doc).description).toHaveLength(8000);
  });

  it('REQ-GRM-015 rejects documentation on a field with a bad usage at the exact path', () => {
    const doc = clone(minimalBase) as GrammarDocument;
    const field = doc.records?.AAA?.fields?.[0] as unknown as Record<string, unknown>;
    field.usage = 'must';
    expect(issuesOf(() => validateGrammar(doc))).toEqual([
      expect.objectContaining({ path: '/records/AAA/fields/0/usage', keyword: 'enum' }),
    ]);
  });
});

describe('issue paths', () => {
  it('REQ-GRM-001 escapes record ids in JSON Pointers', () => {
    const doc = {
      ...clone(minimalBase),
      structure: [{ record: 'a/b~c', min: 1, max: 1 }],
      records: { 'a/b~c': { fields: [{ id: '1', type: 'AN', min: 4, max: 3 }], extra: 1 } },
    };
    expect(issuesOf(() => validateGrammar(doc))).toContainEqual(
      expect.objectContaining({ path: '/records/a~1b~0c/extra', keyword: 'additionalProperties' }),
    );
    delete (doc.records['a/b~c'] as { extra?: number }).extra;
    expect(issuesOf(() => validateGrammar(doc))).toEqual([
      expect.objectContaining({ path: '/records/a~1b~0c/fields/0/max', keyword: 'maxAtLeastMin' }),
    ]);
  });

  it('REQ-GRM-001 applies the max default of 1 to structure nodes', () => {
    const doc = { ...clone(minimalBase), structure: [{ record: 'AAA', min: 2 }] };
    expect(issuesOf(() => validateGrammar(doc))).toEqual([
      expect.objectContaining({ path: '/structure/0/max', keyword: 'maxAtLeastMin' }),
    ]);
  });

  it('REQ-GRM-001 checks min and max on composite sub-fields and nested groups', () => {
    const doc = {
      ...clone(minimalBase),
      structure: [{ group: 'G', children: [{ record: 'AAA' }, { record: 'ZZZ' }] }],
      records: {
        AAA: { fields: [{ id: 'C', composite: [{ id: '1', type: 'AN', min: 9, max: 2 }] }] },
      },
    };
    expect(issuesOf(() => validateGrammar(doc))).toEqual([
      expect.objectContaining({ path: '/structure/0/children/1/record', keyword: 'recordExists' }),
      expect.objectContaining({
        path: '/records/AAA/fields/0/composite/0/max',
        keyword: 'maxAtLeastMin',
      }),
    ]);
  });

  it('REQ-GRM-001 reports one issue per problem and a count in the message', () => {
    try {
      validateGrammar({ grammar: 1 });
    } catch (error) {
      expect(isSpurError(error) && error.message).toBe('Grammar document is invalid: 6 issues');
      return;
    }
    throw new Error('expected a SpurError');
  });

  it('REQ-GRM-001 rejects non-object input', () => {
    expect(issuesOf(() => parseGrammar('just a string', 'yaml'))).toEqual([
      expect.objectContaining({ path: '', keyword: 'type' }),
    ]);
  });
});
