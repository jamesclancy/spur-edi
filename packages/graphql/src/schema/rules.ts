import { editypeSchema, newId } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type { RuleRec, TenantData } from '../records.ts';
import { loadOrNull } from '../sources/index.ts';
import {
  byId,
  compact,
  done,
  EditypeEnum,
  failed,
  idSchema,
  loadOrThrow,
  mustGet,
  payloadOf,
  upsert,
  validate,
} from './common.ts';
import { Mapping, MappingVersion } from './mappings.ts';
import { Partner, PartnerGroup } from './partners.ts';

export const TranslationRule = builder.objectRef<RuleRec>('TranslationRule').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    fromEditype: t.expose('fromEditype', { type: EditypeEnum }),
    fromMessageType: t.exposeString('fromMessageType'),
    alt: t.exposeString('alt'),
    fromPartner: t.field({
      type: Partner,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.partner, r.fromPartnerId),
    }),
    fromGroup: t.field({
      type: PartnerGroup,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.partnerGroup, r.fromGroupId),
    }),
    toPartner: t.field({
      type: Partner,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.partner, r.toPartnerId),
    }),
    toGroup: t.field({
      type: PartnerGroup,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.partnerGroup, r.toGroupId),
    }),
    mapping: t.field({
      type: Mapping,
      resolve: (r, _, ctx) => loadOrThrow(ctx.loaders.mapping, r.mappingId, 'Mapping'),
    }),
    pinnedVersion: t.field({
      type: MappingVersion,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.mappingVersion, r.pinnedVersionId),
    }),
    priority: t.exposeInt('priority'),
    active: t.exposeBoolean('active'),
  }),
});

const RuleFilter = builder.inputType('RuleFilter', {
  fields: (t) => ({
    fromEditype: t.field({ type: EditypeEnum }),
    fromMessageType: t.string(),
    mappingId: t.id(),
    partnerId: t.id(),
    active: t.boolean(),
  }),
});

const TranslationRuleInput = builder.inputType('TranslationRuleInput', {
  fields: (t) => ({
    id: t.id(),
    fromEditype: t.field({ type: EditypeEnum, required: true }),
    fromMessageType: t.string({ required: true }),
    alt: t.string(),
    fromPartnerId: t.id(),
    fromGroupId: t.id(),
    toPartnerId: t.id(),
    toGroupId: t.id(),
    mappingId: t.id({ required: true }),
    pinnedVersionId: t.id(),
    priority: t.int(),
    active: t.boolean(),
  }),
});

const ResolveTranslationInput = builder.inputType('ResolveTranslationInput', {
  fields: (t) => ({
    fromEditype: t.field({ type: EditypeEnum, required: true }),
    fromMessageType: t.string({ required: true }),
    alt: t.string(),
    fromPartnerId: t.id(),
    toPartnerId: t.id(),
  }),
});

const nullableId = idSchema.nullish().transform((v) => v ?? null);
const ruleInputSchema = z.object({
  id: idSchema.optional(),
  fromEditype: editypeSchema,
  fromMessageType: z.string().trim().min(1, 'Must not be empty'),
  alt: z.string().default(''),
  fromPartnerId: nullableId,
  fromGroupId: nullableId,
  toPartnerId: nullableId,
  toGroupId: nullableId,
  mappingId: idSchema,
  pinnedVersionId: nullableId,
  priority: z.number().int().default(0),
  active: z.boolean().default(true),
});

const TranslationRulePayload = payloadOf(
  'TranslationRulePayload',
  'translationRule',
  TranslationRule,
);

interface Candidate {
  rule: RuleRec;
  score: number;
}
const TranslationCandidate = builder.objectRef<Candidate>('TranslationCandidate').implement({
  fields: (t) => ({
    rule: t.expose('rule', { type: TranslationRule }),
    score: t.exposeInt('score'),
  }),
});

interface Resolution {
  rule: RuleRec | null;
  score: number | null;
  candidates: Candidate[];
  errorCode: string | null;
}
const TranslationResolution = builder.objectRef<Resolution>('TranslationResolution').implement({
  description: 'Which translation rule fires for the given inputs, and why (REQ-PRT-011).',
  fields: (t) => ({
    rule: t.expose('rule', { type: TranslationRule, nullable: true }),
    score: t.exposeInt('score', { nullable: true }),
    candidates: t.expose('candidates', { type: [TranslationCandidate] }),
    errorCode: t.exposeString('errorCode', { nullable: true }),
  }),
});

interface ResolveArgs {
  fromEditype: string;
  fromMessageType: string;
  alt?: string | null;
  fromPartnerId?: string | null;
  toPartnerId?: string | null;
}

/** Section 12 specificity score: 8 sender, 4 receiver, 2 sender group, 1 receiver group. */
export function resolveTranslation(data: TenantData, input: ResolveArgs): Resolution {
  const inGroup = (groupId: string, partnerId: string | null | undefined) =>
    partnerId != null &&
    (byId(data.partnerGroups, groupId)?.memberIds.includes(partnerId) ?? false);
  const candidates: Candidate[] = [];
  for (const rule of data.rules) {
    if (!rule.active || rule.fromEditype !== input.fromEditype) continue;
    if (rule.fromMessageType !== input.fromMessageType || rule.alt !== (input.alt ?? '')) continue;
    if (rule.fromPartnerId !== null && rule.fromPartnerId !== input.fromPartnerId) continue;
    if (rule.toPartnerId !== null && rule.toPartnerId !== input.toPartnerId) continue;
    if (rule.fromGroupId !== null && !inGroup(rule.fromGroupId, input.fromPartnerId)) continue;
    if (rule.toGroupId !== null && !inGroup(rule.toGroupId, input.toPartnerId)) continue;
    const score =
      (rule.fromPartnerId ? 8 : 0) +
      (rule.toPartnerId ? 4 : 0) +
      (rule.fromGroupId ? 2 : 0) +
      (rule.toGroupId ? 1 : 0);
    candidates.push({ rule, score });
  }
  candidates.sort((a, b) => b.score - a.score || b.rule.priority - a.rule.priority);
  const best = candidates[0];
  return best
    ? { rule: best.rule, score: best.score, candidates, errorCode: null }
    : { rule: null, score: null, candidates, errorCode: 'NO_TRANSLATION' };
}

builder.queryFields((t) => ({
  translationRules: t.field({
    type: [TranslationRule],
    args: { filter: t.arg({ type: RuleFilter }) },
    resolve: (_, { filter: f }, ctx) =>
      ctx.data.rules.filter(
        (r) =>
          (f?.fromEditype == null || r.fromEditype === f.fromEditype) &&
          (f?.fromMessageType == null || r.fromMessageType === f.fromMessageType) &&
          (f?.mappingId == null || r.mappingId === f.mappingId) &&
          (f?.partnerId == null || [r.fromPartnerId, r.toPartnerId].includes(f.partnerId)) &&
          (f?.active == null || r.active === f.active),
      ),
  }),
  resolveTranslation: t.field({
    type: TranslationResolution,
    args: { input: t.arg({ type: ResolveTranslationInput, required: true }) },
    resolve: (_, { input }, ctx) => resolveTranslation(ctx.data, input),
  }),
}));

builder.mutationFields((t) => ({
  upsertTranslationRule: t.field({
    authScopes: { developer: true },
    type: TranslationRulePayload,
    args: { input: t.arg({ type: TranslationRuleInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(ruleInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('translationRule', v.errors);
      const { id, ...rest } = v.value;
      if (id) mustGet(ctx.data.rules, id, 'TranslationRule');
      mustGet(ctx.data.mappings, rest.mappingId, 'Mapping');
      const rule: RuleRec = { ...rest, id: id ?? newId(ctx.clock) };
      const tie = ctx.data.rules.find(
        (r) =>
          r.id !== rule.id &&
          r.active &&
          rule.active &&
          r.priority === rule.priority &&
          (
            [
              'fromEditype',
              'fromMessageType',
              'alt',
              'fromPartnerId',
              'toPartnerId',
              'fromGroupId',
              'toGroupId',
            ] as const
          ).every((k) => r[k] === rule[k]),
      );
      if (tie) {
        return failed('translationRule', [
          {
            field: ['input', 'priority'],
            code: 'AMBIGUOUS_TRANSLATION',
            message: `Rule ${tie.id} matches the same inputs with the same priority`,
          },
        ]);
      }
      return done('translationRule', upsert(ctx.data.rules, rule));
    },
  }),
}));
