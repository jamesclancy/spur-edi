import {
  editypeSchema,
  envelopeProfileSettingsSchema,
  newId,
  partnerAttributesSchema,
} from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type {
  EnvelopeProfileRec,
  PartnerGroupRec,
  PartnerIdentifierRec,
  PartnerRec,
} from '../records.ts';
import { loadAll, loadOrNull } from '../sources/index.ts';
import {
  byId,
  codeSchema,
  compact,
  connectionOf,
  DeletePayload,
  done,
  EditypeEnum,
  failed,
  idSchema,
  mustGet,
  nameSchema,
  page,
  pageArgs,
  payloadOf,
  upsert,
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
      resolve: (p, _, ctx) => ctx.loaders.envelopeProfilesOfPartner.load(p.id),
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

/** Code-point order, so the mock and Postgres sources agree whatever the collation. */
const byCode = (a: { code: string }, b: { code: string }) =>
  a.code < b.code ? -1 : a.code > b.code ? 1 : 0;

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
  id: idSchema.optional(),
  code: codeSchema,
  name: nameSchema,
  isSelf: z.boolean().optional(),
  active: z.boolean().optional(),
  ackSlaMinutes: z.number().int().positive().optional(),
  attributes: partnerAttributesSchema.optional(),
  identifiers: z
    .array(z.object({ standard: codeSchema, qualifier: z.string(), value: codeSchema }))
    .optional(),
});

const partnerGroupInputSchema = z.object({
  id: idSchema.optional(),
  code: codeSchema,
  name: nameSchema,
  memberIds: z.array(idSchema),
});

const envelopeProfileInputSchema = z.object({
  id: idSchema.optional(),
  partnerId: idSchema.optional(),
  editype: editypeSchema,
  settings: envelopeProfileSettingsSchema,
});

const PartnerPayload = payloadOf('PartnerPayload', 'partner', Partner);
const PartnerGroupPayload = payloadOf('PartnerGroupPayload', 'partnerGroup', PartnerGroup);
const EnvelopeProfilePayload = payloadOf(
  'EnvelopeProfilePayload',
  'envelopeProfile',
  EnvelopeProfile,
);

builder.queryFields((t) => ({
  partners: t.field({
    type: PartnerConnection,
    args: { filter: t.arg({ type: PartnerFilter }), ...pageArgs() },
    resolve: (_, { filter, ...args }, ctx) => {
      const search = filter?.search?.toLowerCase();
      const groupMembers = filter?.groupId
        ? (byId(ctx.data.partnerGroups, filter.groupId)?.memberIds ?? [])
        : null;
      const rows = ctx.data.partners.filter(
        (p) =>
          (!search || `${p.code} ${p.name}`.toLowerCase().includes(search)) &&
          (filter?.active == null || p.active === filter.active) &&
          (filter?.isSelf == null || p.isSelf === filter.isSelf) &&
          (groupMembers === null || groupMembers.includes(p.id)),
      );
      return page(args, rows);
    },
  }),
  partnerGroups: t.field({
    type: PartnerGroupConnection,
    args: { filter: t.arg({ type: PartnerGroupFilter }), ...pageArgs() },
    resolve: (_, { filter, ...args }, ctx) => {
      const search = filter?.search?.toLowerCase();
      const rows = ctx.data.partnerGroups
        .filter((g) => !search || `${g.code} ${g.name}`.toLowerCase().includes(search))
        .sort(byCode);
      return page(args, rows);
    },
  }),
  partner: t.field({
    type: Partner,
    nullable: true,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => byId(ctx.data.partners, id),
  }),
}));

builder.mutationFields((t) => ({
  upsertPartner: t.field({
    authScopes: { developer: true },
    type: PartnerPayload,
    args: { input: t.arg({ type: PartnerInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(partnerInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('partner', v.errors);
      const { identifiers, ...rest } = v.value;
      const existing = rest.id ? mustGet(ctx.data.partners, rest.id, 'Partner') : null;
      const partner: PartnerRec = {
        isSelf: false,
        active: true,
        ackSlaMinutes: null,
        attributes: {},
        identifiers: [],
        ...existing,
        ...rest,
        id: existing?.id ?? newId(ctx.clock),
      };
      if (identifiers) {
        partner.identifiers = identifiers.map((i) => ({ ...i, id: newId(ctx.clock) }));
      }
      return done('partner', upsert(ctx.data.partners, partner));
    },
  }),
  deletePartner: t.field({
    authScopes: { developer: true },
    type: DeletePayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => {
      const partner = mustGet(ctx.data.partners, id, 'Partner');
      ctx.data.partners.splice(ctx.data.partners.indexOf(partner), 1);
      return { deletedId: id, errors: [] };
    },
  }),
  upsertPartnerGroup: t.field({
    authScopes: { developer: true },
    type: PartnerGroupPayload,
    args: { input: t.arg({ type: PartnerGroupInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(partnerGroupInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('partnerGroup', v.errors);
      const { id, ...rest } = v.value;
      for (const memberId of rest.memberIds) mustGet(ctx.data.partners, memberId, 'Partner');
      if (id) mustGet(ctx.data.partnerGroups, id, 'PartnerGroup');
      const group = { ...rest, id: id ?? newId(ctx.clock) };
      return done('partnerGroup', upsert(ctx.data.partnerGroups, group));
    },
  }),
  upsertEnvelopeProfile: t.field({
    authScopes: { developer: true },
    type: EnvelopeProfilePayload,
    args: { input: t.arg({ type: EnvelopeProfileInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(envelopeProfileInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('envelopeProfile', v.errors);
      const { id, partnerId, ...rest } = v.value;
      if (partnerId) mustGet(ctx.data.partners, partnerId, 'Partner');
      if (id) mustGet(ctx.data.envelopeProfiles, id, 'EnvelopeProfile');
      const profile = { ...rest, partnerId: partnerId ?? null, id: id ?? newId(ctx.clock) };
      return done('envelopeProfile', upsert(ctx.data.envelopeProfiles, profile));
    },
  }),
}));
