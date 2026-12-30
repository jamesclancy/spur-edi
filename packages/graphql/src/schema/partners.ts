import {
  editypeSchema,
  envelopeProfileSettingsSchema,
  partnerAttributesSchema,
} from '@spur/domain';
import { z } from 'zod';
import { recordAudit } from '../audit.ts';
import { builder } from '../builder.ts';
import type {
  EnvelopeProfileRec,
  PartnerGroupRec,
  PartnerIdentifierRec,
  PartnerRec,
} from '../records.ts';
import { loadAll, loadOrNull, type SourceResult } from '../sources/index.ts';
import {
  codeSchema,
  connectionOf,
  DeletePayload,
  done,
  EditypeEnum,
  failed,
  INCLUDE_ARCHIVED,
  idSchema,
  nameSchema,
  notFound,
  optional,
  pageArgs,
  pageFrom,
  payloadOf,
  unarchived,
  validate,
} from './common.ts';

export const Partner = builder.objectRef<PartnerRec>('Partner');
export const PartnerGroup = builder.objectRef<PartnerGroupRec>('PartnerGroup');
export const EnvelopeProfile = builder.objectRef<EnvelopeProfileRec>('EnvelopeProfile');
const PartnerIdentifier = builder.objectRef<PartnerIdentifierRec>('PartnerIdentifier');

PartnerIdentifier.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    standard: t.exposeString('standard'),
    qualifier: t.exposeString('qualifier'),
    value: t.exposeString('value'),
  }),
});

Partner.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    code: t.exposeString('code'),
    name: t.exposeString('name'),
    isSelf: t.exposeBoolean('isSelf'),
    active: t.exposeBoolean('active'),
    ackSlaMinutes: t.exposeInt('ackSlaMinutes', { nullable: true }),
    attributes: t.expose('attributes', { type: 'JSON' }),
    identifiers: t.expose('identifiers', { type: [PartnerIdentifier] }),
    groups: t.field({
      type: [PartnerGroup],
      resolve: (p, _, ctx) => ctx.loaders.groupsOfPartner.load(p.id),
    }),
    envelopeProfiles: t.field({
      type: [EnvelopeProfile],
      args: { includeArchived: t.arg.boolean(INCLUDE_ARCHIVED) },
      resolve: async (p, { includeArchived }, ctx) =>
        unarchived(await ctx.loaders.envelopeProfilesOfPartner.load(p.id), includeArchived),
    }),
  }),
});

PartnerGroup.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    code: t.exposeString('code'),
    name: t.exposeString('name'),
    members: t.field({
      type: [Partner],
      resolve: (g, _, ctx) => loadAll(ctx.loaders.partner, g.memberIds),
    }),
  }),
});

EnvelopeProfile.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    partner: t.field({
      type: Partner,
      nullable: true,
      resolve: (e, _, ctx) => loadOrNull(ctx.loaders.partner, e.partnerId),
    }),
    editype: t.expose('editype', { type: EditypeEnum }),
    settings: t.expose('settings', { type: 'JSON' }),
  }),
});

const PartnerConnection = connectionOf(Partner);

const PartnerFilter = builder.inputType('PartnerFilter', {
  fields: (t) => ({
    search: t.string(),
    active: t.boolean(),
    isSelf: t.boolean(),
    groupId: t.id(),
  }),
});

const PartnerGroupConnection = connectionOf(PartnerGroup);

// CR-024: lists every group of the tenant, members or not.
const PartnerGroupFilter = builder.inputType('PartnerGroupFilter', {
  fields: (t) => ({
    search: t.string({ description: 'Matches code or name, as PartnerFilter.search does.' }),
  }),
});

const PartnerIdentifierInput = builder.inputType('PartnerIdentifierInput', {
  fields: (t) => ({
    standard: t.string({ required: true }),
    qualifier: t.string({ required: true }),
    value: t.string({ required: true }),
  }),
});

const PartnerInput = builder.inputType('PartnerInput', {
  fields: (t) => ({
    id: t.id(),
    code: t.string({ required: true }),
    name: t.string({ required: true }),
    isSelf: t.boolean(),
    active: t.boolean(),
    ackSlaMinutes: t.int(),
    attributes: t.field({ type: 'JSON' }),
    identifiers: t.field({ type: [PartnerIdentifierInput] }),
  }),
});

const PartnerGroupInput = builder.inputType('PartnerGroupInput', {
  fields: (t) => ({
    id: t.id(),
    code: t.string({ required: true }),
    name: t.string({ required: true }),
    memberIds: t.idList({ required: true }),
  }),
});

const EnvelopeProfileInput = builder.inputType('EnvelopeProfileInput', {
  fields: (t) => ({
    id: t.id(),
    partnerId: t.id(),
    editype: t.field({ type: EditypeEnum, required: true }),
    settings: t.field({ type: 'JSON', required: true }),
  }),
});

const partnerInputSchema = z.object({
  id: optional(idSchema),
  code: codeSchema,
  name: nameSchema,
  isSelf: optional(z.boolean()),
  active: optional(z.boolean()),
  // CR-032: null clears the deadline (tenant default, then 24 hours); left out keeps it.
  ackSlaMinutes: z.number().int().positive().nullish(),
  attributes: optional(partnerAttributesSchema),
  identifiers: optional(
    z
      .array(z.object({ standard: codeSchema, qualifier: z.string(), value: codeSchema }))
      .superRefine((identifiers, ctx) => {
        const seen = new Set<string>();
        identifiers.forEach((i, at) => {
          const key = JSON.stringify([i.standard, i.qualifier, i.value]);
          if (seen.has(key)) {
            ctx.addIssue({ code: 'custom', path: [at], message: 'Duplicate identifier' });
          }
          seen.add(key);
        });
      }),
  ),
});

const partnerGroupInputSchema = z.object({
  id: optional(idSchema),
  code: codeSchema,
  name: nameSchema,
  memberIds: z.array(idSchema).transform((ids) => [...new Set(ids)]),
});

const envelopeProfileInputSchema = z
  .object({
    id: optional(idSchema),
    partnerId: idSchema.nullish(),
    editype: editypeSchema,
    settings: envelopeProfileSettingsSchema,
  })
  .refine((e) => e.settings.editype === e.editype, {
    path: ['settings', 'editype'],
    message: 'Must be the editype of the profile',
  });

const PartnerPayload = payloadOf('PartnerPayload', 'partner', Partner);
const PartnerGroupPayload = payloadOf('PartnerGroupPayload', 'partnerGroup', PartnerGroup);
const EnvelopeProfilePayload = payloadOf(
  'EnvelopeProfilePayload',
  'envelopeProfile',
  EnvelopeProfile,
);

const partnerPayload = (r: SourceResult<PartnerRec>) =>
  'ok' in r ? done('partner', r.ok) : failed('partner', r.errors);
const groupPayload = (r: SourceResult<PartnerGroupRec>) =>
  'ok' in r ? done('partnerGroup', r.ok) : failed('partnerGroup', r.errors);
const profilePayload = (r: SourceResult<EnvelopeProfileRec>) =>
  'ok' in r ? done('envelopeProfile', r.ok) : failed('envelopeProfile', r.errors);

builder.queryFields((t) => ({
  partners: t.field({
    type: PartnerConnection,
    args: {
      filter: t.arg({ type: PartnerFilter }),
      includeArchived: t.arg.boolean(INCLUDE_ARCHIVED),
      ...pageArgs(),
    },
    resolve: (_, { filter, includeArchived, ...args }, ctx) =>
      pageFrom(args, (slice) =>
        ctx.sources.partners.listPartners(
          { ...filter, includeArchived: includeArchived === true },
          slice,
        ),
      ),
  }),
  partnerGroups: t.field({
    type: PartnerGroupConnection,
    args: {
      filter: t.arg({ type: PartnerGroupFilter }),
      includeArchived: t.arg.boolean(INCLUDE_ARCHIVED),
      ...pageArgs(),
    },
    resolve: (_, { filter, includeArchived, ...args }, ctx) =>
      pageFrom(args, (slice) =>
        ctx.sources.partners.listPartnerGroups(
          filter?.search ?? null,
          slice,
          includeArchived === true,
        ),
      ),
  }),
  partner: t.field({
    type: Partner,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => ctx.loaders.partner.load(id),
  }),
}));

builder.mutationFields((t) => ({
  upsertPartner: t.field({
    authScopes: { developer: true },
    type: PartnerPayload,
    args: { input: t.arg({ type: PartnerInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(partnerInputSchema, input, ['input']);
      if (!v.ok) return failed('partner', v.errors);
      return partnerPayload(await ctx.sources.partners.upsertPartner(v.value, recordAudit(ctx)));
    },
  }),
  deletePartner: t.field({
    authScopes: { developer: true },
    type: DeletePayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      const result = await ctx.sources.partners.deletePartner(id, recordAudit(ctx));
      if (result === null) throw notFound('Partner', id);
      return 'ok' in result
        ? { deletedId: id, errors: [] }
        : { deletedId: null, errors: result.errors };
    },
  }),
  upsertPartnerGroup: t.field({
    authScopes: { developer: true },
    type: PartnerGroupPayload,
    args: { input: t.arg({ type: PartnerGroupInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(partnerGroupInputSchema, input, ['input']);
      if (!v.ok) return failed('partnerGroup', v.errors);
      return groupPayload(await ctx.sources.partners.upsertPartnerGroup(v.value, recordAudit(ctx)));
    },
  }),
  upsertEnvelopeProfile: t.field({
    authScopes: { developer: true },
    type: EnvelopeProfilePayload,
    args: { input: t.arg({ type: EnvelopeProfileInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(envelopeProfileInputSchema, input, ['input']);
      if (!v.ok) return failed('envelopeProfile', v.errors);
      return profilePayload(
        await ctx.sources.partners.upsertEnvelopeProfile(v.value, recordAudit(ctx)),
      );
    },
  }),
}));
