import { channelSettingsBaseSchema, channelTypeSchema, directionSchema } from '@spur/domain';
import { z } from 'zod';
import { recordAudit } from '../audit.ts';
import { builder } from '../builder.ts';
import type { ChannelRec } from '../records.ts';
import type { ChannelTestOutcome, SourceResult } from '../sources/index.ts';
import {
  codeSchema,
  DirectionEnum,
  done,
  failed,
  INCLUDE_ARCHIVED,
  idSchema,
  nameSchema,
  notFound,
  optional,
  payloadOf,
  unarchived,
  validate,
} from './common.ts';

export const Channel = builder.objectRef<ChannelRec>('Channel').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    code: t.exposeString('code'),
    name: t.exposeString('name'),
    direction: t.expose('direction', { type: DirectionEnum }),
    type: t.exposeString('type'),
    settings: t.expose('settings', { type: 'JSON' }),
    hasSecret: t.exposeBoolean('hasSecret', {
      description: 'Whether a secret is stored. Secrets are never returned (REQ-CH-004).',
    }),
    scheduleCron: t.exposeString('scheduleCron', { nullable: true }),
    timezone: t.exposeString('timezone', { nullable: true }),
    filenameTemplate: t.exposeString('filenameTemplate', { nullable: true }),
    archive: t.exposeBoolean('archive'),
    active: t.exposeBoolean('active'),
    lastSuccessAt: t.expose('lastSuccessAt', { type: 'DateTime', nullable: true }),
    // CR-065 decision point 2 (REQ-CH-011): the channel's health entry, as `lastSuccessAt`.
    consecutiveFailures: t.int({ resolve: (c) => c.consecutiveFailures ?? 0 }),
    lastErrorCode: t.string({ nullable: true, resolve: (c) => c.lastErrorCode ?? null }),
  }),
});

const ChannelInput = builder.inputType('ChannelInput', {
  fields: (t) => ({
    id: t.id(),
    code: t.string({ required: true }),
    name: t.string({ required: true }),
    direction: t.field({ type: DirectionEnum, required: true }),
    type: t.string({ required: true }),
    settings: t.field({ type: 'JSON', required: true }),
    scheduleCron: t.string(),
    timezone: t.string(),
    filenameTemplate: t.string(),
    archive: t.boolean(),
    active: t.boolean(),
  }),
});

const isTimeZone = (value: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

const channelInputSchema = z.object({
  id: optional(idSchema),
  code: codeSchema,
  name: nameSchema,
  direction: directionSchema,
  type: channelTypeSchema,
  settings: channelSettingsBaseSchema,
  // Null clears these three; the time zone goes back to UTC (SPEC-Q-268).
  scheduleCron: z.string().min(1).nullish(),
  timezone: z.string().refine(isTimeZone, 'Must be an IANA time zone').nullish(),
  filenameTemplate: z.string().min(1).nullish(),
  archive: optional(z.boolean()),
  active: optional(z.boolean()),
});

const ChannelPayload = payloadOf('ChannelPayload', 'channel', Channel);

const ChannelTestResult = builder.objectRef<ChannelTestOutcome>('ChannelTestResult').implement({
  description: 'Outcome of a connection test (REQ-CH-005).',
  fields: (t) => ({
    ok: t.exposeBoolean('ok'),
    latencyMs: t.exposeInt('latencyMs', { nullable: true }),
    errorCode: t.exposeString('errorCode', { nullable: true }),
    message: t.exposeString('message', { nullable: true }),
  }),
});

const payload = (r: SourceResult<ChannelRec>) =>
  'ok' in r ? done('channel', r.ok) : failed('channel', r.errors);

builder.queryFields((t) => ({
  channels: t.field({
    type: [Channel],
    args: {
      direction: t.arg({ type: DirectionEnum }),
      includeArchived: t.arg.boolean(INCLUDE_ARCHIVED),
    },
    resolve: async (_, { direction, includeArchived }, ctx) =>
      unarchived(await ctx.sources.channels.list(direction ?? null), includeArchived),
  }),
  egressAddresses: t.stringList({
    description: 'Fixed outbound IP addresses partners can allow-list.',
    resolve: (_, __, ctx) => [...ctx.sources.channels.egressAddresses()],
  }),
}));

builder.mutationFields((t) => ({
  upsertChannel: t.field({
    authScopes: { developer: true },
    type: ChannelPayload,
    args: { input: t.arg({ type: ChannelInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const v = validate(channelInputSchema, input, ['input']);
      if (!v.ok) return failed('channel', v.errors);
      return payload(await ctx.sources.channels.upsert(v.value, recordAudit(ctx)));
    },
  }),
  setChannelSecret: t.field({
    authScopes: { admin: true },
    type: ChannelPayload,
    args: {
      channelId: t.arg.id({ required: true }),
      secret: t.arg({ type: 'JSON', required: true }),
    },
    resolve: async (_, { channelId, secret }, ctx) => {
      const v = validate(z.record(z.string(), z.unknown()), secret, ['secret']);
      if (!v.ok) return failed('channel', v.errors);
      const result = await ctx.sources.channels.setSecret(channelId, v.value, recordAudit(ctx));
      if (result === null) throw notFound('Channel', channelId);
      return payload(result);
    },
  }),
  testChannel: t.field({
    authScopes: { developer: true },
    type: ChannelTestResult,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      const result = await ctx.sources.channels.test(id);
      if (result === null) throw notFound('Channel', id);
      return result;
    },
  }),
}));
