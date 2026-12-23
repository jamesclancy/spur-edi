// WP-120 (CR-028): `syntax.transactionSetId` and `syntax.x12Version`, two optional X12-only
// properties. The demo set id ZZ1 and every other value here are invented (REQ-GRM-012).
import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  type Editype,
  type GrammarDocument,
  type GrammarIssue,
  grammarSchema,
  parseGrammar,
  validateGrammar,
  X12_ONLY_KEYWORD,
} from '../src/index.ts';
import { validGrammars } from './fixtures/valid/grammars.ts';
import { sampleFiles, validFiles } from './load.ts';

function issuesOf(run: () => unknown): GrammarIssue[] {
  try {
    run();
  } catch (error) {
    if (!isSpurError(error)) throw error;
    expect(error.code).toBe('GRAMMAR_INVALID');
    return (error.details as { issues: GrammarIssue[] }).issues;
  }
  throw new Error('expected a SpurError');
}

/** A minimal base grammar of `editype` with `syntax` extras. */
function grammar(editype: Editype, syntax: Record<string, unknown> = {}): GrammarDocument {
  return {
    grammar: 1,
    editype,
    messageType: 'ZZ_DEMO_UNIT',
    version: 1,
    extends: null,
    syntax: { decimalMark: '.', ...syntax },
    structure: [{ record: 'ZAA', min: 1, max: 1 }],
    records: { ZAA: { fields: [{ id: 'ZAA01', type: 'AN', max: 3, start: 1, length: 3 }] } },
  } as GrammarDocument;
}

const formatOf = (path: string): 'yaml' | 'json' => (path.endsWith('.json') ? 'json' : 'yaml');

describe('WP-120 AC1 existing grammars still load', () => {
  it('AC1 REQ-GRM-001 every pack sample and valid fixture file loads unchanged', () => {
    const files = { ...sampleFiles, ...validFiles };
    expect(Object.keys(sampleFiles).length).toBeGreaterThan(0);
    for (const [path, text] of Object.entries(files)) {
      // The section 9 example omits records on purpose (SPEC-Q-018); valid.test.ts covers it.
      if (/orders-section9\.(yaml|json)$/.test(path)) continue;
      expect(() => parseGrammar(text, formatOf(path)), path).not.toThrow();
    }
  });

  it.each(Object.entries(validGrammars))(
    'AC1 REQ-GRM-001 valid fixture %s loads unchanged',
    (_, doc) => {
      expect(validateGrammar(structuredClone(doc))).toEqual(doc);
    },
  );
});

describe('WP-120 AC2 transactionSetId and x12Version in the schema (CR-028)', () => {
  it('AC2 CR-028 the syntax definition carries both properties exactly as CR-028 gives them', () => {
    const defs = grammarSchema.$defs as unknown as Record<
      string,
      { properties: Record<string, unknown> }
    >;
    const syntax = defs.syntax;
    expect(syntax?.properties.transactionSetId).toEqual({
      description: "X12: the ST01 value of this grammar's transaction set.",
      type: 'string',
      pattern: '^[A-Z0-9]{3}$',
    });
    expect(syntax?.properties.x12Version).toEqual({
      description: 'X12: the version this grammar describes (GS08 / ST03 family).',
      enum: ['00401', '00501'],
    });
  });

  for (const [id, version] of [
    ['ZZ1', '00501'],
    ['850', '00401'],
    ['A9Z', '00501'],
  ] as const) {
    it(`AC2 REQ-GRM-001 an x12 grammar with transactionSetId ${id} and x12Version ${version} loads`, () => {
      const doc = grammar('x12', { transactionSetId: id, x12Version: version });
      expect(validateGrammar(structuredClone(doc))).toEqual(doc);
      expect(parseGrammar(JSON.stringify(doc), 'json').syntax).toMatchObject({
        transactionSetId: id,
        x12Version: version,
      });
    });
  }

  it('AC2 REQ-GRM-001 either property alone is fine on an x12 grammar', () => {
    expect(() => validateGrammar(grammar('x12', { transactionSetId: 'ZZ1' }))).not.toThrow();
    expect(() => validateGrammar(grammar('x12', { x12Version: '00401' }))).not.toThrow();
  });

  for (const bad of ['zz1', 'ZZ12', 'Z1', 'ZZ-', '']) {
    it(`AC2 REQ-GRM-001 transactionSetId ${JSON.stringify(bad)} is rejected with the property named`, () => {
      const issues = issuesOf(() => validateGrammar(grammar('x12', { transactionSetId: bad })));
      expect(issues).toContainEqual(
        expect.objectContaining({ path: '/syntax/transactionSetId', keyword: 'pattern' }),
      );
    });
  }

  for (const bad of ['00301', '005010', '501', 501]) {
    it(`AC2 REQ-GRM-001 x12Version ${JSON.stringify(bad)} is rejected with the property named`, () => {
      const issues = issuesOf(() => validateGrammar(grammar('x12', { x12Version: bad })));
      expect(issues).toContainEqual(
        expect.objectContaining({ path: '/syntax/x12Version', keyword: 'enum' }),
      );
    });
  }

  const others: readonly Editype[] = ['edifact', 'csv', 'fixed', 'xml', 'json', 'raw'];
  for (const editype of others) {
    for (const [key, value] of [
      ['transactionSetId', 'ZZ1'],
      ['x12Version', '00501'],
    ] as const) {
      it(`AC2 CR-028 ${key} on an ${editype} grammar is rejected with the property named`, () => {
        const issues = issuesOf(() => validateGrammar(grammar(editype, { [key]: value })));
        expect(issues).toEqual([
          {
            path: `/syntax/${key}`,
            keyword: X12_ONLY_KEYWORD,
            message: `${key} is allowed on x12 grammars only, not on ${editype}`,
          },
        ]);
      });
    }
  }

  it('AC2 CR-028 parseGrammar rejects both properties on an EDIFACT grammar, each named', () => {
    const doc = grammar('edifact', { transactionSetId: 'ZZ1', x12Version: '00501' });
    const issues = issuesOf(() => parseGrammar(JSON.stringify(doc), 'json'));
    expect(issues.map((i) => i.path)).toEqual(['/syntax/transactionSetId', '/syntax/x12Version']);
  });

  it('AC2 CR-028 an EDIFACT overlay that sets transactionSetId is rejected too', () => {
    const overlay = {
      grammar: 1,
      editype: 'edifact',
      messageType: 'ORDERS_D96A',
      version: 2,
      extends: 'edifact/ORDERS_D96A@1',
      syntax: { transactionSetId: 'ZZ1' },
    };
    const issues = issuesOf(() => validateGrammar(overlay));
    expect(issues.map((i) => [i.path, i.keyword])).toEqual([
      ['/syntax/transactionSetId', X12_ONLY_KEYWORD],
    ]);
  });
});
