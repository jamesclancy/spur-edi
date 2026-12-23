import { editypeSchema, SpurError } from '@spur/domain';
import type { CompiledPartnerGroup, CompiledTranslationRule } from '@spur/ports';
import { z } from 'zod';

/** The part of a rule that decides when it fires. A rule not saved yet has no mapping version. */
export type RuleFilter = Omit<CompiledTranslationRule, 'mappingId' | 'mappingVersionId'>;

export type RuleGroup = Pick<CompiledPartnerGroup, 'id' | 'partnerIds'>;

/** Partner filters of a rule that matched the document. Each one adds its points to the score. */
export interface MatchedFilters {
  fromPartner: boolean;
  toPartner: boolean;
  fromGroup: boolean;
  toGroup: boolean;
}

/** Group id to the ids of its partners. */
export type GroupMembers = ReadonlyMap<string, ReadonlySet<string>>;

export const refSchema = z.string().min(1);

export const ruleFilterSchema = z.object({
  id: refSchema,
  fromEditype: editypeSchema,
  fromMessageType: z.string(),
  alt: z.string(),
  fromPartnerId: refSchema.optional(),
  fromGroupId: refSchema.optional(),
  toPartnerId: refSchema.optional(),
  toGroupId: refSchema.optional(),
  priority: z.int(),
});

export const ruleGroupSchema = z.object({ id: refSchema, partnerIds: z.array(refSchema) });

/** Throws CONFIG_INVALID with the failing paths and messages only, never the values. */
export function assertValid(schema: z.ZodType, value: unknown, what: string): void {
  const result = schema.safeParse(value);
  if (result.success) return;
  const problems = result.error.issues
    .slice(0, 20)
    .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`);
  throw new SpurError('CONFIG_INVALID', `${what} failed validation`, { details: { problems } });
}

/**
 * Indexes group membership. A rule on a group that is not given is CONFIG_INVALID: read as an
 * empty group, it would silently never match and never be reported as ambiguous.
 */
export function indexGroups(
  rules: readonly RuleFilter[],
  groups: readonly RuleGroup[],
): GroupMembers {
  const members = new Map(groups.map((g) => [g.id, new Set(g.partnerIds)]));
  for (const rule of rules) {
    for (const groupId of [rule.fromGroupId, rule.toGroupId]) {
      if (groupId !== undefined && !members.has(groupId)) {
        throw new SpurError('CONFIG_INVALID', 'Translation rule names an unknown partner group', {
          details: { ruleId: rule.id, groupId },
        });
      }
    }
  }
  return members;
}

/** The section 12 scoring table (REQ-PRT-010). */
export function scoreOf(matched: MatchedFilters): number {
  return (
    (matched.fromPartner ? 8 : 0) +
    (matched.toPartner ? 4 : 0) +
    (matched.fromGroup ? 2 : 0) +
    (matched.toGroup ? 1 : 0)
  );
}

/** The filters a rule sets. A candidate matches all of them, so they are also what it scores on. */
export function filtersOf(rule: RuleFilter): MatchedFilters {
  return {
    fromPartner: rule.fromPartnerId !== undefined,
    toPartner: rule.toPartnerId !== undefined,
    fromGroup: rule.fromGroupId !== undefined,
    toGroup: rule.toGroupId !== undefined,
  };
}

/** Orders ids by code unit, so no result depends on row order or locale. */
export const compareIds = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
