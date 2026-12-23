import { editypeSchema } from '@spur/domain';
import type { CompiledConfig, CompiledTranslationRule } from '@spur/ports';
import { z } from 'zod';
import {
  assertValid,
  compareIds,
  filtersOf,
  indexGroups,
  type MatchedFilters,
  refSchema,
  ruleFilterSchema,
  ruleGroupSchema,
  scoreOf,
} from './score.ts';

const inputSchema = z.object({
  fromEditype: editypeSchema,
  fromMessageType: z.string(),
  alt: z.string().optional(),
  fromPartnerId: refSchema.optional(),
  toPartnerId: refSchema.optional(),
});

const sourceSchema = z.object({
  translationRules: z.array(
    ruleFilterSchema.extend({ mappingId: refSchema, mappingVersionId: refSchema }),
  ),
  partnerGroups: z.array(ruleGroupSchema),
});

/** The document to translate. An unknown sender or receiver is left out: no filter matches it. */
export type TranslationInput = z.infer<typeof inputSchema>;

/** The parts of the tenant's snapshot the resolver reads. */
export type TranslationRuleSource = Pick<CompiledConfig, 'translationRules' | 'partnerGroups'>;

export interface TranslationCandidate {
  rule: CompiledTranslationRule;
  score: number;
  matched: MatchedFilters;
}

export interface TranslationWin {
  errorCode?: undefined;
  /** Carries the `mappingVersionId` to run (REQ-SCR-010). */
  rule: CompiledTranslationRule;
  score: number;
  /** Every scored candidate, best first; the first is the winner (REQ-PRT-011). */
  candidates: TranslationCandidate[];
}

export interface TranslationMiss {
  errorCode: 'NO_TRANSLATION';
  candidates: [];
}

/** The best candidates tie, so no rule fires (Q-262). */
export interface TranslationTie {
  errorCode: 'AMBIGUOUS_TRANSLATION';
  candidates: TranslationCandidate[];
}

export type TranslationResolution = TranslationWin | TranslationMiss | TranslationTie;

/**
 * Picks the translation rule for a document (REQ-PRT-010): the highest score wins, then the
 * highest priority. The result does not depend on the order of the rules.
 */
export function resolveTranslation(
  input: TranslationInput,
  config: TranslationRuleSource,
): TranslationResolution {
  assertValid(inputSchema, input, 'Translation input');
  assertValid(sourceSchema, config, 'Translation rules');
  const members = indexGroups(config.translationRules, config.partnerGroups);
  const { fromPartnerId: sender, toPartnerId: receiver, alt = '' } = input;

  const isPartner = (filter: string | undefined, partner: string | undefined): boolean =>
    filter === undefined || filter === partner;
  const inGroup = (filter: string | undefined, partner: string | undefined): boolean =>
    filter === undefined || (partner !== undefined && members.get(filter)?.has(partner) === true);

  const candidates = config.translationRules
    .filter(
      (rule) =>
        rule.fromEditype === input.fromEditype &&
        rule.fromMessageType === input.fromMessageType &&
        rule.alt === alt &&
        isPartner(rule.fromPartnerId, sender) &&
        isPartner(rule.toPartnerId, receiver) &&
        inGroup(rule.fromGroupId, sender) &&
        inGroup(rule.toGroupId, receiver),
    )
    .map((rule): TranslationCandidate => {
      const matched = filtersOf(rule);
      return { rule, score: scoreOf(matched), matched };
    })
    .sort(
      (a, b) =>
        b.score - a.score || b.rule.priority - a.rule.priority || compareIds(a.rule.id, b.rule.id),
    );

  const [best, next] = candidates;
  if (best === undefined) return { errorCode: 'NO_TRANSLATION', candidates: [] };
  // SPEC-Q-262: section 12 says a tie cannot reach run time, but the save check covers rules only.
  // Firing neither rule is safer than translating with the wrong mapping.
  if (next?.score === best.score && next.rule.priority === best.rule.priority) {
    return { errorCode: 'AMBIGUOUS_TRANSLATION', candidates };
  }
  return { rule: best.rule, score: best.score, candidates };
}
