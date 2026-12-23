import { describe, expect, it } from 'vitest';
import { findAmbiguousRules, type RuleFilter } from '../../src/index.ts';
import { group, groups, rule } from './support.ts';

describe('findAmbiguousRules', () => {
  it.each([
    ['no filters', {}, {}, {}],
    ['the same sender', { fromPartnerId: 'S' }, { fromPartnerId: 'S' }, { fromPartnerId: 'S' }],
    ['the same receiver', { toPartnerId: 'R' }, { toPartnerId: 'R' }, { toPartnerId: 'R' }],
    ['the same group', { fromGroupId: 'GS' }, { fromGroupId: 'GS' }, { fromPartnerId: 'S' }],
    [
      'the same sender and receiver group',
      { fromPartnerId: 'S', toGroupId: 'GR' },
      { fromPartnerId: 'S', toGroupId: 'GR' },
      { fromPartnerId: 'S', toPartnerId: 'R' },
    ],
  ])('REQ-PRT-010 AC5 two rules with %s are reported with an example', (_name, a, b, example) => {
    const rules = [rule('b', b), rule('a', a)];
    expect(findAmbiguousRules(rules, groups)).toEqual([{ rules: [rules[1], rules[0]], example }]);
  });

  it('REQ-PRT-010 AC5 rules on two groups that share a partner are reported with that partner', () => {
    const shared = [group('G1', 'P1', 'P3', 'P2'), group('G2', 'P4', 'P3', 'P2')];
    const rules = [
      rule('a', { fromGroupId: 'G1', toPartnerId: 'R' }),
      rule('b', { fromGroupId: 'G2', toPartnerId: 'R' }),
    ];
    expect(findAmbiguousRules(rules, shared)).toEqual([
      { rules, example: { fromPartnerId: 'P2', toPartnerId: 'R' } },
    ]);
    const receivers = [rule('a', { toGroupId: 'G1' }), rule('b', { toGroupId: 'G2' })];
    expect(findAmbiguousRules(receivers, shared)).toEqual([
      { rules: receivers, example: { toPartnerId: 'P2' } },
    ]);
  });

  it.each<[string, Partial<RuleFilter>, Partial<RuleFilter>]>([
    ['distinct priorities', { priority: 1 }, { priority: 2 }],
    ['distinct scores', { fromPartnerId: 'S' }, { toPartnerId: 'R' }],
    ['a partner and a group that holds it', { fromPartnerId: 'S' }, { fromGroupId: 'GS' }],
    ['different senders', { fromPartnerId: 'S' }, { fromPartnerId: 'S2' }],
    ['groups that share no partner', { fromGroupId: 'GS' }, { fromGroupId: 'OTHER' }],
    [
      'a shared sender only',
      { fromGroupId: 'GS', toPartnerId: 'R' },
      { fromGroupId: 'GS', toPartnerId: 'X' },
    ],
    [
      'a partner outside its own group filter',
      { fromPartnerId: 'S', fromGroupId: 'OTHER' },
      { fromPartnerId: 'S', fromGroupId: 'GS' },
    ],
    ['different alts', {}, { alt: 'rush' }],
    ['different message types', {}, { fromMessageType: 'INVOIC' }],
    ['different editypes', {}, { fromEditype: 'x12' }],
  ])('REQ-PRT-010 AC5 %s are safe', (_name, a, b) => {
    expect(findAmbiguousRules([rule('a', a), rule('b', b)], groups)).toEqual([]);
  });

  it('REQ-PRT-010 AC5 every tying pair is reported, even below a more specific rule', () => {
    const rules = [rule('c'), rule('a'), rule('b'), rule('d', { fromPartnerId: 'S' })];
    const ids = findAmbiguousRules(rules, groups).map((p) => p.rules.map((r) => r.id));
    expect(ids).toHaveLength(3);
    expect(ids).toEqual(
      expect.arrayContaining([
        ['a', 'b'],
        ['a', 'c'],
        ['b', 'c'],
      ]),
    );
  });

  it('REQ-PRT-010 AC5 a proposed rule needs no mapping version', () => {
    const proposed: RuleFilter = {
      id: 'new',
      fromEditype: 'x12',
      fromMessageType: '850',
      alt: '',
      priority: 0,
    };
    expect(findAmbiguousRules([proposed], [])).toEqual([]);
  });

  it('REQ-PRT-010 invalid rules, invalid groups and unknown groups throw CONFIG_INVALID', () => {
    const invalid = expect.objectContaining({ code: 'CONFIG_INVALID' });
    expect(() => findAmbiguousRules([rule('')], groups)).toThrow(invalid);
    expect(() => findAmbiguousRules([], [group('G', '')])).toThrow(invalid);
    expect(() => findAmbiguousRules([rule('a', { fromGroupId: 'MISSING' })], groups)).toThrow(
      invalid,
    );
  });
});
