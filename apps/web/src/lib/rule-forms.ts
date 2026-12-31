import type { JsonSchema } from '@spur/ui';
import type {
  ConfigTranslationRulesQuery,
  Editype,
  ResolveTranslationInput,
  TranslationRuleInput,
} from '../gql/graphql';
import {
  defined,
  editype,
  idOf,
  labelOf,
  pick,
  type RoutingChoices,
  str,
  text,
  type Values,
} from './routing-forms';

// Translation rule forms (WP-515, section 13 `TranslationRuleInput` and
// `ResolveTranslationInput`), choosing partners, groups and mappings by code like the route form.

export type RuleRow = ConfigTranslationRulesQuery['translationRules'][number];

/** Section 13 `TranslationRuleInput`. */
export function ruleFormSchema(c: RoutingChoices): JsonSchema {
  return {
    type: 'object',
    properties: {
      fromEditype: { ...editype(), title: 'From editype' },
      fromMessageType: text('From message type'),
      alt: {
        type: 'string',
        title: 'Alt',
        description: 'Alternative translation key; empty for none.',
      },
      fromPartnerId: pick('From partner', c.partners),
      fromGroupId: pick('From group', c.groups),
      toPartnerId: pick('To partner', c.partners),
      toGroupId: pick('To group', c.groups),
      mappingId: pick('Mapping', c.mappings),
      pinnedVersionId: pick(
        'Pinned version',
        c.mappingVersions,
        'Not set means the current published version.',
      ),
      priority: { type: 'integer', default: 0, title: 'Priority' },
      active: { type: 'boolean', default: true, title: 'Active' },
    },
    required: ['fromEditype', 'fromMessageType', 'mappingId', 'priority'],
  };
}

/** A stored rule as values for `ruleFormSchema`. */
export function ruleFormValues(r: RuleRow, c: RoutingChoices): Record<string, unknown> {
  return defined({
    fromEditype: r.fromEditype,
    fromMessageType: r.fromMessageType,
    alt: r.alt || undefined,
    fromPartnerId: labelOf(c.partners, r.fromPartner?.id),
    fromGroupId: labelOf(c.groups, r.fromGroup?.id),
    toPartnerId: labelOf(c.partners, r.toPartner?.id),
    toGroupId: labelOf(c.groups, r.toGroup?.id),
    mappingId: labelOf(c.mappings, r.mapping.id),
    pinnedVersionId: labelOf(c.mappingVersions, r.pinnedVersion?.id),
    priority: r.priority,
    active: r.active,
  });
}

/** Form values as a `TranslationRuleInput`. */
export function ruleInput(values: Values, c: RoutingChoices, id?: string): TranslationRuleInput {
  return {
    id,
    fromEditype: values.fromEditype as Editype,
    fromMessageType: String(values.fromMessageType ?? ''),
    alt: str(values.alt) ?? '',
    fromPartnerId: idOf(c.partners, values.fromPartnerId),
    fromGroupId: idOf(c.groups, values.fromGroupId),
    toPartnerId: idOf(c.partners, values.toPartnerId),
    toGroupId: idOf(c.groups, values.toGroupId),
    mappingId: idOf(c.mappings, values.mappingId) ?? '',
    pinnedVersionId: idOf(c.mappingVersions, values.pinnedVersionId),
    priority: typeof values.priority === 'number' ? values.priority : 0,
    active: values.active !== false,
  };
}

/** Section 13 `ResolveTranslationInput`: the which-rule-fires tester (REQ-PRT-011). */
export function testerFormSchema(c: RoutingChoices): JsonSchema {
  const { properties = {} } = ruleFormSchema(c);
  const keys = ['fromEditype', 'fromMessageType', 'alt', 'fromPartnerId', 'toPartnerId'];
  return {
    type: 'object',
    properties: Object.fromEntries(keys.map((k) => [k, properties[k] as JsonSchema])),
    required: ['fromEditype', 'fromMessageType'],
  };
}

export function resolveInput(values: Values, c: RoutingChoices): ResolveTranslationInput {
  return {
    fromEditype: values.fromEditype as Editype,
    fromMessageType: String(values.fromMessageType ?? ''),
    alt: str(values.alt),
    fromPartnerId: idOf(c.partners, values.fromPartnerId),
    toPartnerId: idOf(c.partners, values.toPartnerId),
  };
}

type RuleLike = Pick<RuleRow, 'fromPartner' | 'fromGroup' | 'toPartner' | 'toGroup'>;

/** Who a rule applies to: `from GLOBEX to RETAIL`, or `any partner`. */
export function ruleParties(r: RuleLike, c: RoutingChoices): string {
  const from = labelOf(c.partners, r.fromPartner?.id) ?? labelOf(c.groups, r.fromGroup?.id);
  const to = labelOf(c.partners, r.toPartner?.id) ?? labelOf(c.groups, r.toGroup?.id);
  const parts = [from && `from ${from}`, to && `to ${to}`].filter(Boolean);
  return parts.length ? parts.join(' ') : 'any partner';
}

/** One line naming a rule: message, parties, mapping and priority. */
export function ruleLabel(r: Omit<RuleRow, 'archivedAt'>, c: RoutingChoices): string {
  const alt = r.alt ? ` alt ${r.alt}` : '';
  const mapping = labelOf(c.mappings, r.mapping.id) ?? r.mapping.id;
  return `${r.fromEditype} ${r.fromMessageType}${alt}, ${ruleParties(r, c)}, ${mapping}, priority ${r.priority}`;
}
