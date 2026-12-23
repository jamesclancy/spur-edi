import { editypeSchema } from '@spur/domain';
import type { CompiledConfig, CompiledTranslationRule } from '@spur/ports';
import { z } from 'zod';
import {
  assertValid,
  compareIds,
  filtersOf,
  type GroupMembers,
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

/** Resolves documents against one snapshot's rules. */
export type TranslationResolver = (input: TranslationInput) => TranslationResolution;

const typeKey = (editype: string, messageType: string, alt: string): string =>
  JSON.stringify([editype, messageType, alt]);

/**
 * Validates and indexes the rules and groups once, for a caller that resolves many documents.
 * The rules must not change afterwards.
 */
export function createTranslationResolver(config: TranslationRuleSource): TranslationResolver {
  assertValid(sourceSchema, config, 'Translation rules');
  const members = indexGroups(config.translationRules, config.partnerGroups);
  const byType = new Map<string, CompiledTranslationRule[]>();
  for (const rule of config.translationRules) {
    const key = typeKey(rule.fromEditype, rule.fromMessageType, rule.alt);
    const rules = byType.get(key);
    if (rules === undefined) byType.set(key, [rule]);
    else rules.push(rule);
  }
  return (input) => {
    assertValid(inputSchema, input, 'Translation input');
    const { fromEditype, fromMessageType, alt = '' } = input;
    return resolve(input, byType.get(typeKey(fromEditype, fromMessageType, alt)) ?? [], members);
  };
}

/**
 * Picks the translation rule for a document (REQ-PRT-010): the highest score wins, then the
 * highest priority. The result does not depend on the order of the rules.
 */
export function resolveTranslation(
  input: TranslationInput,
  config: TranslationRuleSource,
): TranslationResolution {
  return createTranslationResolver(config)(input);
}

/** `rules` all have the document's editype, message type and `alt`. */
function resolve(
  input: TranslationInput,
  rules: readonly CompiledTranslationRule[],
  members: GroupMembers,
): TranslationResolution {
  const { fromPartnerId: sender, toPartnerId: receiver } = input;

  const isPartner = (filter: string | undefined, partner: string | undefined): boolean =>
    filter === undefined || filter === partner;
  const inGroup = (filter: string | undefined, partner: string | undefined): boolean =>
    filter === undefined || (partner !== undefined && members.get(filter)?.has(partner) === true);

  const candidates = rules
    .filter(
      (rule) =>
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
