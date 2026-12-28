// WP-706 AC2, AC7 and AC8: grammar validation parses a `template` grammar's template text (Q-744
// points 2 and 3) and caps its UTF-8 length (Q-790 points 2 and 3).
import { isSpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  type GrammarDocument,
  type GrammarIssue,
  grammarSource,
  parseTemplate,
  resolveGrammar,
  TEMPLATE_MAX_BYTES,
  TEMPLATE_MAX_DEPTH,
  utf8Length,
  validateGrammar,
} from '../src/index.ts';

const letter = (template: string): GrammarDocument => ({
  grammar: 1,
  editype: 'template',
  messageType: 'zz_letter_v1',
  version: 1,
  syntax: { charset: 'UTF-8', template },
  structure: [{ record: 'AAA', min: 1, max: 1 }],
  records: { AAA: { fields: [{ id: '1', type: 'AN', max: 3 }] } },
});

function issuesOf(run: () => unknown): GrammarIssue[] {
  try {
    run();
  } catch (error) {
    if (!isSpurError(error)) throw error;
    expect(error.code).toBe('GRAMMAR_INVALID');
    return (error.details as { issues: GrammarIssue[] }).issues;
  }
  throw new Error('expected GRAMMAR_INVALID');
}

const errorOf = (text: string) => {
  const result = parseTemplate(text);
  if (result.ok) throw new Error('expected a parse error');
  return result.error;
};

describe('WP-706 template parse check at grammar validation', () => {
  it('WP-706 AC2 Q-744 an unclosed each fails with GRAMMAR_INVALID naming line and column', () => {
    const issues = issuesOf(() => validateGrammar(letter('Order\n  {{#each AAA}}{{1}}\n')));
    expect(issues).toEqual([
      expect.objectContaining({
        path: '/syntax/template',
        keyword: 'template',
        line: 2,
        column: 3,
      }),
    ]);
    expect(issues[0]?.message).toContain('line 2, column 3');
    expect(issues[0]?.message).toContain('unclosed {{#each}}');
  });

  it('WP-706 AC2 Q-744 other faults name the line and column of the tag', () => {
    expect(errorOf('a\nb {{/each}}')).toMatchObject({ line: 2, column: 3 });
    expect(errorOf('{{#if A/x}}{{/each}}')).toMatchObject({ line: 1, column: 12 });
    expect(errorOf('{{#if A/x}}{{/each}}').reason).toContain('line 1, column 1');
    expect(errorOf('x {{#unless a}}{{/unless}}').reason).toContain('unknown block');
    expect(errorOf('x\n\n  {{ab')).toMatchObject({ line: 3, column: 3 });
    expect(errorOf('{{}}').reason).toBe('empty tag');
    // Path faults point inside the tag, at the column of the bad character.
    expect(errorOf('{{A[x=1}}')).toMatchObject({ line: 1, column: 8 });
    expect(errorOf('{{#each A/}}')).toMatchObject({ line: 1, column: 11 });
    expect(errorOf('{{A[0]/x}}').reason).toContain('positive integer');
    expect(errorOf('{{__proto__}}').reason).toContain('reserved');
    expect(errorOf('{{ a }}').reason).toContain('expected a record or group name');
  });

  it('WP-706 Q-744 a fault message never quotes the template text', () => {
    const secret = 'SECRET-VALUE';
    const { reason } = errorOf(`{{#each ${secret}}}{{/if}}`);
    expect(reason).not.toContain(secret);
    expect(errorOf(`{{${secret}[x=${secret}}}`).reason).not.toContain(secret);
  });

  it('WP-706 Q-744 parses values, composite and repeated addresses, blocks and the literal {{', () => {
    const result = parseTemplate(
      '{{{{x}} {{G[1]/R[F=a/b]/C516[2].5025}}{{#each G[last]}}{{#if F[2]}}y{{/if}}{{/each}}',
    );
    expect(result).toEqual({
      ok: true,
      template: {
        parts: [
          { kind: 'text', text: '{{x}} ' },
          {
            kind: 'value',
            path: {
              steps: [
                { name: 'G', filters: [], index: 1 },
                {
                  name: 'R',
                  filters: [{ address: { field: 'F' }, op: '=', value: 'a/b' }],
                },
              ],
            },
            field: { field: 'C516', repeat: 2, sub: '5025' },
            line: 1,
            column: 9,
          },
          {
            kind: 'each',
            path: { steps: [{ name: 'G', filters: [], index: 'last' }] },
            body: [
              {
                kind: 'if',
                path: { steps: [] },
                field: { field: 'F', repeat: 2 },
                body: [{ kind: 'text', text: 'y' }],
                line: 1,
                column: 56,
              },
            ],
            line: 1,
            column: 39,
          },
        ],
      },
    });
  });

  it(`WP-706 Q-744 blocks nest at most ${TEMPLATE_MAX_DEPTH} deep`, () => {
    const nest = (n: number) => `${'{{#each A}}'.repeat(n)}${'{{/each}}'.repeat(n)}`;
    expect(parseTemplate(nest(TEMPLATE_MAX_DEPTH)).ok).toBe(true);
    expect(errorOf(nest(TEMPLATE_MAX_DEPTH + 1)).reason).toContain('nest deeper');
  });

  it('WP-706 Q-744 a template of 65,536 characters with 8,000 tags parses in linear time', () => {
    const tag = '{{A/b}}\n'; // 8 characters
    const text = tag.repeat(TEMPLATE_MAX_BYTES / tag.length);
    const start = performance.now();
    const result = parseTemplate(text);
    expect(performance.now() - start).toBeLessThan(500);
    expect(result.ok && result.template.parts.length).toBe(16_384);
    expect(result.ok && result.template.parts.at(-2)).toMatchObject({ line: 8192, column: 1 });
  });

  it('WP-706 AC7 Q-790 an overlay chain whose resolved grammar has no template is GRAMMAR_INVALID', () => {
    // A stored base layer that lost its text (grammarSource takes documents as stored, unchecked).
    const { template: _, ...syntax } = letter('{{AAA/1}}').syntax ?? {};
    const base = { ...letter(''), syntax } as GrammarDocument;
    const overlay: GrammarDocument = {
      grammar: 1,
      editype: 'template',
      messageType: 'zz_letter_v1',
      version: 2,
      extends: { editype: 'template', messageType: 'zz_letter_v1', version: 1 },
      title: 'Documentation only (REQ-GRM-017)',
    };
    expect(validateGrammar(overlay)).toBe(overlay);
    const issues = issuesOf(() =>
      resolveGrammar('template/zz_letter_v1@2', grammarSource([base, overlay])),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({ path: '/syntax/template', keyword: 'required' }),
    );
    // With the text in the overlay, the same chain resolves.
    const withText = { ...overlay, syntax: { template: '{{AAA/1}}' } };
    const resolved = resolveGrammar('template/zz_letter_v1@2', grammarSource([base, withText]));
    expect(resolved.grammar.syntax?.template).toBe('{{AAA/1}}');
  });

  it('WP-706 AC7 Q-790 a resolved template that does not parse is GRAMMAR_INVALID', () => {
    const base = letter('{{AAA/1}}');
    const overlay: GrammarDocument = {
      grammar: 1,
      editype: 'template',
      messageType: 'zz_letter_v1',
      version: 2,
      extends: { editype: 'template', messageType: 'zz_letter_v1', version: 1 },
      syntax: { template: '{{#if AAA/1}}' },
    };
    const issues = issuesOf(() =>
      resolveGrammar('template/zz_letter_v1@2', grammarSource([base, overlay])),
    );
    expect(issues).toEqual([expect.objectContaining({ keyword: 'template', line: 1, column: 1 })]);
  });

  it('WP-706 AC8 Q-790 a template of at most 65,536 characters but over 65,536 bytes fails', () => {
    // '€' is 3 UTF-8 bytes: 21,846 of them are 65,538 bytes in 21,846 characters.
    const euro = '€'.repeat(21_846);
    expect(utf8Length(euro)).toBe(65_538);
    const issues = issuesOf(() => validateGrammar(letter(euro)));
    expect(issues).toEqual([
      expect.objectContaining({ path: '/syntax/template', keyword: 'template' }),
    ]);
    expect(issues[0]?.message).toContain('65536 UTF-8 bytes');
    // 4-byte characters: 16,385 of them are 32,770 UTF-16 units and 65,540 bytes.
    expect(issuesOf(() => validateGrammar(letter('😀'.repeat(16_385))))).toHaveLength(1);
  });

  it('WP-706 AC8 Q-790 a template of exactly 65,537 bytes fails', () => {
    const text = `${'€'.repeat(21_845)}ab`;
    expect([text.length, utf8Length(text)]).toEqual([21_847, TEMPLATE_MAX_BYTES + 1]);
    expect(issuesOf(() => validateGrammar(letter(text)))).toEqual([
      expect.objectContaining({ path: '/syntax/template', keyword: 'template' }),
    ]);
    expect(parseTemplate('x'.repeat(TEMPLATE_MAX_BYTES + 1)).ok).toBe(false);
  });

  it('WP-706 AC8 Q-790 a template of exactly 65,536 bytes passes', () => {
    const text = `${'€'.repeat(21_845)}a`;
    expect([text.length, utf8Length(text)]).toEqual([21_846, TEMPLATE_MAX_BYTES]);
    expect(validateGrammar(letter(text)).syntax?.template).toBe(text);
    expect(validateGrammar(letter('x'.repeat(TEMPLATE_MAX_BYTES))).editype).toBe('template');
  });

  it('WP-706 utf8Length counts surrogate pairs as 4 bytes and a lone surrogate as 3', () => {
    expect(['a', 'é', '€', '😀', '\uD800', '\uDC00x'].map(utf8Length)).toEqual([1, 2, 3, 4, 3, 4]);
  });

  it('WP-706 only template grammars have their template parsed', () => {
    const csv = { ...letter('{{#each'), editype: 'csv' } as unknown as GrammarDocument;
    expect(() => validateGrammar(csv)).not.toThrow();
  });
});
