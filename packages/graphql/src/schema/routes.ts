import {
  editypeSchema,
  mergePolicySchema,
  routeSettingsSchema,
  unknownPartnerPolicySchema,
} from '@spur/domain';
import type { GraphQLError } from 'graphql';
import { z } from 'zod';
import { recordAudit } from '../audit.ts';
import { builder } from '../builder.ts';
import { apiError } from '../errors.ts';
import type { RouteInboundRec, RouteOutboundRec, RouteRec } from '../records.ts';
import {
  type DryRunOutputShape,
  type DryRunResultShape,
  loadOrNull,
  type SourceResult,
} from '../sources/index.ts';
import { checkedUploadKey, NOT_AN_UPLOAD_KEY } from '../uploads.ts';
import { Channel } from './channels.ts';
import {
  codeSchema,
  done,
  EditypeEnum,
  failed,
  INCLUDE_ARCHIVED,
  idSchema,
  loadOrThrow,
  nameSchema,
  optional,
  payloadOf,
  type UserErrorShape,
  unarchived,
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

// SPEC-Q-268: a left-out (or null) `active` or `settings` keeps the stored value; the legs are
// always replaced, and a null leg field means "none".
const routeInputSchema = z.object({
  id: optional(idSchema),
  code: codeSchema,
  name: nameSchema,
  mode: z.enum(['translate', 'passthrough']),
  active: optional(z.boolean()),
  settings: optional(routeSettingsSchema),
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
const routePayload = (r: SourceResult<RouteRec>) =>
  'ok' in r ? done('route', r.ok) : failed('route', r.errors);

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

const DryRunResult = builder.objectRef<DryRunResultShape>('DryRunResult').implement({
  fields: (t) => ({
    ok: t.exposeBoolean('ok'),
    documents: t.exposeInt('documents'),
    outputs: t.expose('outputs', { type: [DryRunOutput] }),
    issues: t.expose('issues', { type: [ValidationIssue] }),
    error: t.expose('error', { type: ArtifactError, nullable: true }),
  }),
});

/**
 * SPEC-Q-298: `DryRunResult` has no `errors` field, so a user error of `dryRunRoute` is a
 * BAD_USER_INPUT GraphQL error whose extensions carry the `UserError` fields (`field`, `reason`).
 */
function userInputError({ field, code, message }: UserErrorShape): GraphQLError {
  const error = apiError('BAD_USER_INPUT', message);
  error.extensions.field = field;
  error.extensions.reason = code;
  return error;
}

builder.queryFields((t) => ({
  routes: t.field({
    type: [Route],
    args: { includeArchived: t.arg.boolean(INCLUDE_ARCHIVED) },
    resolve: async (_, { includeArchived }, ctx) =>
      unarchived(await ctx.sources.routes.list(), includeArchived),
  }),
}));

builder.mutationFields((t) => ({
  upsertRoute: t.field({
    authScopes: { developer: true },
    type: RoutePayload,
    args: { input: t.arg({ type: RouteInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(routeInputSchema, input, ['input']);
      if (!v.ok) return failed('route', v.errors);
      return routePayload(await ctx.sources.routes.upsert(v.value, recordAudit(ctx)));
    },
  }),
  dryRunRoute: t.field({
    authScopes: { developer: true },
    type: DryRunResult,
    args: { routeId: t.arg.id({ required: true }), uploadKey: t.arg.string({ required: true }) },
    resolve: async (_, { routeId, uploadKey }, ctx) => {
      // FIELD_INVALID for a key of another tenant or purpose (REQ-SEC-001, SPEC-Q-138).
      const key = checkedUploadKey(ctx, uploadKey, 'sample');
      if (key === null) {
        throw userInputError({
          field: ['uploadKey'],
          code: 'FIELD_INVALID',
          message: NOT_AN_UPLOAD_KEY,
        });
      }
      const result = await ctx.sources.routes.dryRun(routeId, key);
      if ('errors' in result) {
        const first = result.errors[0];
        // A source that reports errors must name one; an empty list is a bug in the source.
        if (first === undefined) throw apiError('INTERNAL', 'The dry run failed without a reason');
        throw userInputError(first as UserErrorShape);
      }
      return result.ok;
    },
  }),
}));
