import { SpurError } from '@spur/domain';
import type { CompiledTranslationRule } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { resolveTranslation, type TranslationInput } from '../../src/index.ts';
import { group, groups, orders, rule } from './support.ts';

const resolve = (rules: CompiledTranslationRule[], input: Partial<TranslationInput> = {}) =>
  resolveTranslation({ ...orders, ...input }, { translationRules: rules, partnerGroups: groups });

/** The rule for a score: each bit of 8, 4, 2, 1 sets the filter with those points. */
const ruleFor = (score: number): CompiledTranslationRule =>
  rule(`r${score}`, {
    ...(score & 8 && { fromPartnerId: 'S' }),
    ...(score & 4 && { toPartnerId: 'R' }),
    ...(score & 2 && { fromGroupId: 'GS' }),
    ...(score & 1 && { toGroupId: 'GR' }),
  });

describe('resolveTranslation scoring', () => {
  it.each([
    ['no filter', {}, 0],
    ['receiver group', { toGroupId: 'GR' }, 1],
    ['sender group', { fromGroupId: 'GS' }, 2],
    ['both groups', { fromGroupId: 'GS', toGroupId: 'GR' }, 3],
    ['receiver', { toPartnerId: 'R' }, 4],
    ['receiver and its group', { toPartnerId: 'R', toGroupId: 'GR' }, 5],
    ['sender group and receiver', { fromGroupId: 'GS', toPartnerId: 'R' }, 6],
    [
      'sender group, receiver and its group',
      { fromGroupId: 'GS', toPartnerId: 'R', toGroupId: 'GR' },
      7,
    ],
    ['sender', { fromPartnerId: 'S' }, 8],
    ['sender and receiver group', { fromPartnerId: 'S', toGroupId: 'GR' }, 9],
    ['sender and its group', { fromPartnerId: 'S', fromGroupId: 'GS' }, 10],
    [
      'sender, its group and receiver group',
      { fromPartnerId: 'S', fromGroupId: 'GS', toGroupId: 'GR' },
      11,
    ],
    ['sender and receiver', { fromPartnerId: 'S', toPartnerId: 'R' }, 12],
    [
      'sender, receiver and receiver group',
      { fromPartnerId: 'S', toPartnerId: 'R', toGroupId: 'GR' },
      13,
    ],
    [
      'sender, its group and receiver',
      { fromPartnerId: 'S', fromGroupId: 'GS', toPartnerId: 'R' },
      14,
    ],
    [
      'every filter',
      { fromPartnerId: 'S', fromGroupId: 'GS', toPartnerId: 'R', toGroupId: 'GR' },
      15,
    ],
  ])('REQ-PRT-010 AC1 %s scores %#', (_name, filters, score) => {
    const only = rule('only', filters);
    expect(resolve([only])).toEqual({
      rule: only,
      score,
      candidates: [
        {
          rule: only,
          score,
          matched: {
            fromPartner: 'fromPartnerId' in filters,
            toPartner: 'toPartnerId' in filters,
            fromGroup: 'fromGroupId' in filters,
            toGroup: 'toGroupId' in filters,
          },
        },
      ],
    });
  });

  it('REQ-PRT-010 REQ-PRT-011 AC1 the highest score wins and every candidate is listed, best first', () => {
    for (let top = 0; top <= 15; top++) {
      const rules = Array.from({ length: top + 1 }, (_, score) => ruleFor(score));
      const result = resolve(rules);
      expect(result).toMatchObject({ rule: { id: `r${top}` }, score: top });
      expect(result.candidates.map((c) => c.score)).toEqual(rules.map((_, i) => top - i));
    }
  });

  it('REQ-PRT-010 AC1 a higher score beats a higher priority', () => {
    const result = resolve([
      rule('any', { priority: 100 }),
      rule('sender', { fromPartnerId: 'S' }),
    ]);
    expect(result).toMatchObject({ rule: { id: 'sender' }, score: 8 });
  });

  it('REQ-PRT-010 AC2 with equal scores the higher priority wins', () => {
    const rules = [
      rule('a', { priority: -1 }),
      rule('b', { priority: 10 }),
      rule('c', { priority: 9 }),
    ];
    const result = resolve(rules);
    expect(result).toMatchObject({ rule: { id: 'b' }, score: 0 });
    expect(result.candidates.map((c) => c.rule.id)).toEqual(['b', 'c', 'a']);
  });
});

describe('resolveTranslation candidates', () => {
  it.each<[string, Partial<CompiledTranslationRule>]>([
    ['editype', { fromEditype: 'x12' }],
    ['message type', { fromMessageType: 'INVOIC' }],
    ['alt', { alt: 'rush' }],
    ['sender', { fromPartnerId: 'X' }],
    ['receiver', { toPartnerId: 'X' }],
    ['sender group', { fromGroupId: 'OTHER' }],
    ['receiver group', { toGroupId: 'OTHER' }],
    ['sender in its own group filter', { fromPartnerId: 'S', fromGroupId: 'OTHER' }],
    ['sender and receiver swapped', { fromPartnerId: 'R', toPartnerId: 'S' }],
  ])('REQ-PRT-010 AC3 AC4 a rule with another %s is no candidate', (_name, over) => {
    expect(resolve([rule('other', over)])).toEqual({ errorCode: 'NO_TRANSLATION', candidates: [] });
    const both = resolve([rule('other', { ...over, priority: 99 }), rule('any')]);
    expect(both.candidates.map((c) => c.rule.id)).toEqual(['any']);
  });

  it('REQ-PRT-010 AC3 an alt on the document picks only rules with that alt', () => {
    const rules = [rule('plain', { priority: 9 }), rule('rush', { alt: 'rush' })];
    expect(resolve(rules, { alt: 'rush' })).toMatchObject({ rule: { id: 'rush' } });
    expect(resolve(rules, { alt: '' })).toMatchObject({ rule: { id: 'plain' } });
    expect(resolve(rules)).toMatchObject({ rule: { id: 'plain' } });
  });

  it('REQ-PRT-010 AC3 a document without partners matches only rules without partner filters', () => {
    const rules = [rule('any'), ruleFor(8), ruleFor(4), ruleFor(2), ruleFor(1)];
    const { fromEditype, fromMessageType } = orders;
    const result = resolveTranslation(
      { fromEditype, fromMessageType },
      { translationRules: rules, partnerGroups: groups },
    );
    expect(result.candidates.map((c) => c.rule.id)).toEqual(['any']);
  });

  it('REQ-PRT-010 AC4 no rules at all gives NO_TRANSLATION', () => {
    expect(resolve([])).toEqual({ errorCode: 'NO_TRANSLATION', candidates: [] });
  });

  it('REQ-SCR-010 AC7 the result names the mapping version of the rule', () => {
    expect(resolve([rule('a', { mappingVersionId: 'v7' })])).toMatchObject({
      rule: { mappingVersionId: 'v7' },
    });
  });

  it('REQ-PRT-010 Q-262 a tie that reaches run time fires no rule and lists the candidates', () => {
    const result = resolve([rule('b'), rule('low', { priority: -1 }), rule('a')]);
    expect(result).toMatchObject({ errorCode: 'AMBIGUOUS_TRANSLATION' });
    expect(result).not.toHaveProperty('rule');
    expect(result.candidates.map((c) => c.rule.id)).toEqual(['a', 'b', 'low']);
  });

  it('REQ-PRT-010 Q-262 a tie below the winner does not matter', () => {
    const result = resolve([rule('a'), rule('b'), ruleFor(8)]);
    expect(result).toMatchObject({ rule: { id: 'r8' }, score: 8 });
  });
});

describe('resolveTranslation validation', () => {
  const code = (run: () => unknown): string | undefined => {
    try {
      run();
    } catch (error) {
      return error instanceof SpurError ? error.code : 'not a SpurError';
    }
    return undefined;
  };

  it('REQ-PRT-010 invalid input and invalid rules throw CONFIG_INVALID', () => {
    const editype = 'nope' as TranslationInput['fromEditype'];
    expect(code(() => resolve([], { fromEditype: editype }))).toBe('CONFIG_INVALID');
    expect(code(() => resolve([], { fromPartnerId: '' }))).toBe('CONFIG_INVALID');
    expect(code(() => resolve([rule('a', { priority: 0.5 })]))).toBe('CONFIG_INVALID');
    expect(code(() => resolve([rule('a', { mappingVersionId: '' })]))).toBe('CONFIG_INVALID');
    expect(
      code(() => resolveTranslation(orders, { translationRules: [], partnerGroups: [group('')] })),
    ).toBe('CONFIG_INVALID');
  });

  it('REQ-PRT-010 a rule on a group that is not given throws CONFIG_INVALID', () => {
    expect(code(() => resolve([rule('a', { toGroupId: 'MISSING' })]))).toBe('CONFIG_INVALID');
  });
});
