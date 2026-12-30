import { editypeSchema } from '@spur/domain';
import { z } from 'zod';
import { recordAudit } from '../audit.ts';
import { builder } from '../builder.ts';
import type { RuleRec } from '../records.ts';
import {
  loadOrNull,
  type SourceResult,
  type TranslationCandidateShape,
  type TranslationResolutionShape,
} from '../sources/index.ts';
import {
  done,
  EditypeEnum,
  failed,
  INCLUDE_ARCHIVED,
  idSchema,
  loadOrThrow,
  optional,
  payloadOf,
  unarchived,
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

// SPEC-Q-268: a left-out field keeps the stored value on an update and takes the default on a
// create; an explicit null clears a partner, group or pin, and means "left out" for the rest.
const ruleInputSchema = z.object({
  id: optional(idSchema),
  fromEditype: editypeSchema,
  fromMessageType: z.string().trim().min(1, 'Must not be empty'),
  alt: optional(z.string().trim()),
  fromPartnerId: idSchema.nullish(),
  fromGroupId: idSchema.nullish(),
  toPartnerId: idSchema.nullish(),
  toGroupId: idSchema.nullish(),
  mappingId: idSchema,
  pinnedVersionId: idSchema.nullish(),
  priority: optional(z.number().int()),
  active: optional(z.boolean()),
});

const TranslationRulePayload = payloadOf(
  'TranslationRulePayload',
  'translationRule',
  TranslationRule,
);

const rulePayload = (r: SourceResult<RuleRec>) =>
  'ok' in r ? done('translationRule', r.ok) : failed('translationRule', r.errors);

const TranslationCandidate = builder
  .objectRef<TranslationCandidateShape>('TranslationCandidate')
  .implement({
    fields: (t) => ({
      rule: t.expose('rule', { type: TranslationRule }),
      score: t.exposeInt('score'),
    }),
  });

const TranslationResolution = builder
  .objectRef<TranslationResolutionShape>('TranslationResolution')
  .implement({
    description: 'Which translation rule fires for the given inputs, and why (REQ-PRT-011).',
    fields: (t) => ({
      rule: t.expose('rule', { type: TranslationRule, nullable: true }),
      score: t.exposeInt('score', { nullable: true }),
      candidates: t.expose('candidates', { type: [TranslationCandidate] }),
      errorCode: t.exposeString('errorCode', { nullable: true }),
    }),
  });

builder.queryFields((t) => ({
  translationRules: t.field({
    type: [TranslationRule],
    args: { filter: t.arg({ type: RuleFilter }), includeArchived: t.arg.boolean(INCLUDE_ARCHIVED) },
    resolve: async (_, { filter, includeArchived }, ctx) =>
      unarchived(await ctx.sources.rules.list(filter ?? {}), includeArchived),
  }),
  resolveTranslation: t.field({
    type: TranslationResolution,
    args: { input: t.arg({ type: ResolveTranslationInput, required: true }) },
    resolve: (_, { input }, ctx) => ctx.sources.rules.resolve(input),
  }),
}));

builder.mutationFields((t) => ({
  upsertTranslationRule: t.field({
    authScopes: { developer: true },
    type: TranslationRulePayload,
    args: { input: t.arg({ type: TranslationRuleInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(ruleInputSchema, input, ['input']);
      if (!v.ok) return failed('translationRule', v.errors);
      return rulePayload(await ctx.sources.rules.upsert(v.value, recordAudit(ctx)));
    },
  }),
}));
