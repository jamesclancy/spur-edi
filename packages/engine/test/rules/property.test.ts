import type { CompiledTranslationRule } from '@spur/ports';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { findAmbiguousRules, resolveTranslation, type TranslationInput } from '../../src/index.ts';
import { group, rule } from './support.ts';

// Small id sets, so that rules often match, overlap and tie.
const partners = ['P1', 'P2', 'P3'];
const partnerArb = fc.constantFrom(...partners);
const optional = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { nil: undefined });

const groupsArb = fc
  .tuple(fc.subarray(partners), fc.subarray(partners))
  .map(([a, b]) => [group('G1', ...a), group('G2', ...b)]);

const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;

const rulesArb = fc
  .array(
    fc.record({
      alt: fc.constantFrom('', 'rush'),
      priority: fc.integer({ min: 0, max: 2 }),
      fromPartnerId: optional(partnerArb),
      fromGroupId: optional(fc.constantFrom('G1', 'G2')),
      toPartnerId: optional(partnerArb),
      toGroupId: optional(fc.constantFrom('G1', 'G2')),
    }),
    { maxLength: 8 },
  )
  .map((list) =>
    list.map((over, i) => rule(`r${i}`, defined(over) as Partial<CompiledTranslationRule>)),
  );

const shuffledArb = rulesArb.chain((rules) =>
  fc.tuple(
    fc.constant(rules),
    fc.shuffledSubarray(rules, { minLength: rules.length, maxLength: rules.length }),
  ),
);

const document = (alt: string, from?: string, to?: string): TranslationInput => ({
  fromEditype: 'edifact',
  fromMessageType: 'ORDERS',
  alt,
  ...(from !== undefined && { fromPartnerId: from }),
  ...(to !== undefined && { toPartnerId: to }),
});

const documents = ['', 'rush'].flatMap((alt) =>
  [undefined, ...partners].flatMap((from) =>
    [undefined, ...partners].map((to) => document(alt, from, to)),
  ),
);

describe('translation rule properties', () => {
  it('REQ-PRT-010 AC6 shuffling the rules never changes a result', () => {
    fc.assert(
      fc.property(shuffledArb, groupsArb, ([rules, shuffled], partnerGroups) => {
        for (const input of documents) {
          expect(resolveTranslation(input, { translationRules: shuffled, partnerGroups })).toEqual(
            resolveTranslation(input, { translationRules: rules, partnerGroups }),
          );
        }
        expect(findAmbiguousRules(shuffled, partnerGroups)).toEqual(
          findAmbiguousRules(rules, partnerGroups),
        );
      }),
    );
  });

  it('REQ-PRT-010 AC5 the reported pairs are exactly those that tie for some document', () => {
    fc.assert(
      fc.property(rulesArb, groupsArb, (rules, partnerGroups) => {
        const expected = new Set<string>();
        for (const input of documents) {
          const { candidates } = resolveTranslation(input, {
            translationRules: rules,
            partnerGroups,
          });
          for (const a of candidates) {
            for (const b of candidates) {
              if (a.rule.id >= b.rule.id) continue;
              if (a.score !== b.score || a.rule.priority !== b.rule.priority) continue;
              expected.add(`${a.rule.id} ${b.rule.id}`);
            }
          }
        }
        const pairs = findAmbiguousRules(rules, partnerGroups);
        expect(new Set(pairs.map((p) => p.rules.map((r) => r.id).join(' ')))).toEqual(expected);
        expect(pairs).toHaveLength(expected.size);

        for (const { rules: pair, example } of pairs) {
          const input = document(pair[0].alt, example.fromPartnerId, example.toPartnerId);
          expect(
            resolveTranslation(input, { translationRules: pair, partnerGroups }),
          ).toMatchObject({ errorCode: 'AMBIGUOUS_TRANSLATION' });
        }
      }),
    );
  });
});
