import {
  editypeSchema,
  mergePolicySchema,
  newId,
  routeSettingsSchema,
  unknownPartnerPolicySchema,
} from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type { RouteInboundRec, RouteOutboundRec, RouteRec } from '../records.ts';
import { loadOrNull } from '../sources/index.ts';
import { Channel } from './channels.ts';
import {
  codeSchema,
  compact,
  done,
  EditypeEnum,
  failed,
  idSchema,
  loadOrThrow,
  mustGet,
  nameSchema,
  payloadOf,
  upsert,
  validate,
  vocabEnum,
} from './common.ts';
import { ArtifactError, ValidationIssue } from './issues.ts';
import { EnvelopeProfile, Partner, PartnerGroup } from './partners.ts';

const RouteModeEnum = vocabEnum('RouteMode', ['translate', 'passthrough']);
const UnknownPartnerPolicyEnum = vocabEnum('UnknownPartnerPolicy', ['error', 'accept']);

export const Route = builder.objectRef<RouteRec>('Route');
const RouteInbound = builder.objectRef<RouteInboundRec>('RouteInbound');
const RouteOutbound = builder.objectRef<RouteOutboundRec>('RouteOutbound');

Route.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    code: t.exposeString('code'),
    name: t.exposeString('name'),
    mode: t.expose('mode', { type: RouteModeEnum }),
    active: t.exposeBoolean('active'),
    settings: t.expose('settings', { type: 'JSON' }),
    inbound: t.expose('inbound', { type: [RouteInbound] }),
    outbound: t.expose('outbound', { type: [RouteOutbound] }),
  }),
});

RouteInbound.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    channel: t.field({
      type: Channel,
      resolve: (r, _, ctx) => loadOrThrow(ctx.loaders.channel, r.channelId, 'Channel'),
    }),
    editype: t.expose('editype', {
      type: EditypeEnum,
      nullable: true,
      description: 'Null means auto-detect (section 8, Q-011).',
    }),
    messageType: t.exposeString('messageType', { nullable: true }),
    fixedFromPartner: t.field({
      type: Partner,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.partner, r.fixedFromPartnerId),
    }),
    fixedToPartner: t.field({
      type: Partner,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.partner, r.fixedToPartnerId),
    }),
    unknownPartnerPolicy: t.expose('unknownPartnerPolicy', { type: UnknownPartnerPolicyEnum }),
    seq: t.exposeInt('seq'),
  }),
});

RouteOutbound.implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    channel: t.field({
      type: Channel,
      resolve: (r, _, ctx) => loadOrThrow(ctx.loaders.channel, r.channelId, 'Channel'),
    }),
    editype: t.expose('editype', { type: EditypeEnum, nullable: true }),
    messageType: t.exposeString('messageType', { nullable: true }),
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
    testIndicator: t.exposeBoolean('testIndicator', { nullable: true }),
    envelopeProfile: t.field({
      type: EnvelopeProfile,
      nullable: true,
      resolve: (r, _, ctx) => loadOrNull(ctx.loaders.envelopeProfile, r.envelopeProfileId),
    }),
    mergePolicy: t.expose('mergePolicy', { type: 'JSON' }),
    seq: t.exposeInt('seq'),
  }),
});

const RouteInboundInput = builder.inputType('RouteInboundInput', {
  fields: (t) => ({
    channelId: t.id({ required: true }),
    editype: t.field({ type: EditypeEnum }),
    messageType: t.string(),
    fixedFromPartnerId: t.id(),
    fixedToPartnerId: t.id(),
    unknownPartnerPolicy: t.field({ type: UnknownPartnerPolicyEnum, required: true }),
    seq: t.int({ required: true }),
  }),
});

const RouteOutboundInput = builder.inputType('RouteOutboundInput', {
  fields: (t) => ({
    channelId: t.id({ required: true }),
    editype: t.field({ type: EditypeEnum }),
    messageType: t.string(),
    toPartnerId: t.id(),
    toGroupId: t.id(),
    testIndicator: t.boolean(),
    envelopeProfileId: t.id(),
    mergePolicy: t.field({ type: 'JSON', required: true }),
    seq: t.int({ required: true }),
  }),
});

const RouteInput = builder.inputType('RouteInput', {
  fields: (t) => ({
    id: t.id(),
    code: t.string({ required: true }),
    name: t.string({ required: true }),
    mode: t.field({ type: RouteModeEnum, required: true }),
    active: t.boolean(),
    settings: t.field({ type: 'JSON' }),
    inbound: t.field({ type: [RouteInboundInput], required: true }),
    outbound: t.field({ type: [RouteOutboundInput], required: true }),
  }),
});

const nullableId = idSchema.nullish().transform((v) => v ?? null);
const nullable = <T extends z.ZodType>(s: T) => s.nullish().transform((v) => v ?? null);

const routeInputSchema = z.object({
  id: idSchema.optional(),
  code: codeSchema,
  name: nameSchema,
  mode: z.enum(['translate', 'passthrough']),
  active: z.boolean().optional(),
  settings: routeSettingsSchema.optional(),
  inbound: z.array(
    z.object({
      channelId: idSchema,
      editype: nullable(editypeSchema),
      messageType: nullable(z.string().min(1)),
      fixedFromPartnerId: nullableId,
      fixedToPartnerId: nullableId,
      unknownPartnerPolicy: unknownPartnerPolicySchema,
      seq: z.number().int().nonnegative(),
    }),
  ),
  outbound: z.array(
    z.object({
      channelId: idSchema,
      editype: nullable(editypeSchema),
      messageType: nullable(z.string().min(1)),
      toPartnerId: nullableId,
      toGroupId: nullableId,
      testIndicator: nullable(z.boolean()),
      envelopeProfileId: nullableId,
      mergePolicy: mergePolicySchema,
      seq: z.number().int().nonnegative(),
    }),
  ),
});

const RoutePayload = payloadOf('RoutePayload', 'route', Route);

interface DryRunOutputShape {
  editype: RouteOutboundRec['editype'] & string;
  messageType: string | null;
  toPartnerId: string | null;
  channelId: string | null;
  filename: string | null;
  preview: string | null;
}
const DryRunOutput = builder.objectRef<DryRunOutputShape>('DryRunOutput').implement({
  fields: (t) => ({
    editype: t.expose('editype', { type: EditypeEnum }),
    messageType: t.exposeString('messageType', { nullable: true }),
    toPartner: t.field({
      type: Partner,
      nullable: true,
      resolve: (o, _, ctx) => loadOrNull(ctx.loaders.partner, o.toPartnerId),
    }),
    channel: t.field({
      type: Channel,
      nullable: true,
      resolve: (o, _, ctx) => loadOrNull(ctx.loaders.channel, o.channelId),
    }),
    filename: t.exposeString('filename', { nullable: true }),
    preview: t.exposeString('preview', { nullable: true }),
  }),
});

const DryRunResult = builder
  .objectRef<{ ok: boolean; documents: number; outputs: DryRunOutputShape[] }>('DryRunResult')
  .implement({
    fields: (t) => ({
      ok: t.exposeBoolean('ok'),
      documents: t.exposeInt('documents'),
      outputs: t.expose('outputs', { type: [DryRunOutput] }),
      issues: t.field({ type: [ValidationIssue], resolve: () => [] }),
      error: t.field({ type: ArtifactError, nullable: true, resolve: () => null }),
    }),
  });

builder.queryFields((t) => ({
  routes: t.field({ type: [Route], resolve: (_, __, ctx) => ctx.data.routes }),
}));

builder.mutationFields((t) => ({
  upsertRoute: t.field({
    authScopes: { developer: true },
    type: RoutePayload,
    args: { input: t.arg({ type: RouteInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(routeInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('route', v.errors);
      const { id, inbound, outbound, ...rest } = v.value;
      const existing = id ? mustGet(ctx.data.routes, id, 'Route') : null;
      for (const leg of [...inbound, ...outbound])
        mustGet(ctx.data.channels, leg.channelId, 'Channel');
      const route: RouteRec = {
        active: true,
        settings: {},
        ...existing,
        ...rest,
        id: existing?.id ?? newId(ctx.clock),
        inbound: inbound.map((leg) => ({ ...leg, id: newId(ctx.clock) })),
        outbound: outbound.map((leg) => ({ ...leg, id: newId(ctx.clock) })),
      };
      return done('route', upsert(ctx.data.routes, route));
    },
  }),
  dryRunRoute: t.field({
    authScopes: { developer: true },
    type: DryRunResult,
    args: { routeId: t.arg.id({ required: true }), uploadKey: t.arg.string({ required: true }) },
    resolve: (_, { routeId }, ctx) => {
      const route = mustGet(ctx.data.routes, routeId, 'Route');
      const outputs = route.outbound.map((leg) => ({
        editype: leg.editype ?? 'edifact',
        messageType: leg.messageType,
        toPartnerId: leg.toPartnerId,
        channelId: leg.channelId,
        filename: `${route.code}-dry-run.edi`,
        preview: null,
      }));
      return { ok: true, documents: 1, outputs };
    },
  }),
}));
