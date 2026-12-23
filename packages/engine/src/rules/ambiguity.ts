import { z } from 'zod';
import {
  assertValid,
  compareIds,
  filtersOf,
  type GroupMembers,
  indexGroups,
  type RuleFilter,
  type RuleGroup,
  ruleFilterSchema,
  ruleGroupSchema,
  scoreOf,
} from './score.ts';

const rulesSchema = z.array(ruleFilterSchema);
const groupsSchema = z.array(ruleGroupSchema);

/** A sender and receiver both rules match. A side neither rule filters on is left out: any partner. */
export interface TieExample {
  fromPartnerId?: string;
  toPartnerId?: string;
}

export interface AmbiguousRulePair<R extends RuleFilter = RuleFilter> {
  /** Ordered by rule id. */
  rules: [R, R];
  example: TieExample;
}

/** Partners that match one side of a rule, or undefined when the side has no filter. */
function matching(
  partnerId: string | undefined,
  groupId: string | undefined,
  members: GroupMembers,
): ReadonlySet<string> | undefined {
  const group = groupId === undefined ? undefined : members.get(groupId);
  if (partnerId === undefined) return group;
  return new Set(group === undefined || group.has(partnerId) ? [partnerId] : []);
}

type Overlap = { partnerId?: string };

/** The lowest partner id in both sets, `{}` when any partner will do, undefined when none does. */
function overlap(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
): Overlap | undefined {
  if (a === undefined && b === undefined) return {};
  const [first] = [...(a ?? b ?? [])].filter((id) => b === undefined || b.has(id)).sort(compareIds);
  return first === undefined ? undefined : { partnerId: first };
}

/**
 * Finds every pair of rules that can tie on score and priority for some sender and receiver
 * (REQ-PRT-010, `AMBIGUOUS_TRANSLATION`). Pass all active rules and groups as they will be after
 * the save. Empty means the set is safe.
 *
 * A candidate scores on every filter it sets, and each filter has its own power of two, so a
 * rule's score is fixed and two rules score the same only when they set the same filters. They
 * then tie exactly when some sender and some receiver match both. A pair is reported even when a
 * third, more specific rule would win for the example: whether two rules tie must not depend on
 * another rule staying in place.
 */
export function findAmbiguousRules<R extends RuleFilter>(
  rules: readonly R[],
  groups: readonly RuleGroup[],
): AmbiguousRulePair<R>[] {
  assertValid(rulesSchema, rules, 'Translation rules');
  assertValid(groupsSchema, groups, 'Partner groups');
  const members = indexGroups(rules, groups);

  const pairs: AmbiguousRulePair<R>[] = [];
  const comparable = new Map<
    string,
    { rule: R; from: ReadonlySet<string> | undefined; to: ReadonlySet<string> | undefined }[]
  >();
  for (const rule of [...rules].sort((a, b) => compareIds(a.id, b.id))) {
    const key = JSON.stringify([
      rule.fromEditype,
      rule.fromMessageType,
      rule.alt,
      rule.priority,
      scoreOf(filtersOf(rule)),
    ]);
    const from = matching(rule.fromPartnerId, rule.fromGroupId, members);
    const to = matching(rule.toPartnerId, rule.toGroupId, members);
    const earlier = comparable.get(key) ?? [];
    for (const other of earlier) {
      const sender = overlap(other.from, from);
      const receiver = overlap(other.to, to);
      if (sender === undefined || receiver === undefined) continue;
      pairs.push({
        rules: [other.rule, rule],
        example: {
          ...(sender.partnerId !== undefined && { fromPartnerId: sender.partnerId }),
          ...(receiver.partnerId !== undefined && { toPartnerId: receiver.partnerId }),
        },
      });
    }
    earlier.push({ rule, from, to });
    comparable.set(key, earlier);
  }
  return pairs;
}
