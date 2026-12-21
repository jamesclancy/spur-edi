import { channelSettingsBaseSchema, channelTypeSchema, directionSchema, newId } from '@spur/domain';
import { z } from 'zod';
import { builder } from '../builder.ts';
import type { ChannelRec } from '../records.ts';
import {
  codeSchema,
  compact,
  DirectionEnum,
  done,
  failed,
  idSchema,
  mustGet,
  nameSchema,
  payloadOf,
  upsert,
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

const channelInputSchema = z.object({
  id: idSchema.optional(),
  code: codeSchema,
  name: nameSchema,
  direction: directionSchema,
  type: channelTypeSchema,
  settings: channelSettingsBaseSchema,
  scheduleCron: z.string().min(1).optional(),
  timezone: z.string().min(1).optional(),
  filenameTemplate: z.string().min(1).optional(),
  archive: z.boolean().optional(),
  active: z.boolean().optional(),
});

const ChannelPayload = payloadOf('ChannelPayload', 'channel', Channel);

type TestResult = {
  ok: boolean;
  latencyMs: number | null;
  errorCode: string | null;
  message: string | null;
};
const ChannelTestResult = builder.objectRef<TestResult>('ChannelTestResult').implement({
  description: 'Outcome of a connection test (REQ-CH-005).',
  fields: (t) => ({
    ok: t.exposeBoolean('ok'),
    latencyMs: t.exposeInt('latencyMs', { nullable: true }),
    errorCode: t.exposeString('errorCode', { nullable: true }),
    message: t.exposeString('message', { nullable: true }),
  }),
});

builder.queryFields((t) => ({
  channels: t.field({
    type: [Channel],
    args: { direction: t.arg({ type: DirectionEnum }) },
    resolve: (_, { direction }, ctx) =>
      ctx.data.channels.filter((c) => direction == null || c.direction === direction),
  }),
  egressAddresses: t.stringList({
    description: 'Fixed outbound IP addresses partners can allow-list.',
    resolve: () => ['203.0.113.10', '203.0.113.11'],
  }),
}));

builder.mutationFields((t) => ({
  upsertChannel: t.field({
    authScopes: { developer: true },
    type: ChannelPayload,
    args: { input: t.arg({ type: ChannelInput, required: true }) },
    resolve: (_, { input }, ctx) => {
      const v = validate(channelInputSchema, compact(input), ['input']);
      if (!v.ok) return failed('channel', v.errors);
      const existing = v.value.id ? mustGet(ctx.data.channels, v.value.id, 'Channel') : null;
      const channel: ChannelRec = {
        hasSecret: false,
        scheduleCron: null,
        timezone: null,
        filenameTemplate: null,
        archive: false,
        active: true,
        lastSuccessAt: null,
        ...existing,
        ...v.value,
        id: existing?.id ?? newId(ctx.clock),
      };
      return done('channel', upsert(ctx.data.channels, channel));
    },
  }),
  setChannelSecret: t.field({
    authScopes: { admin: true },
    type: ChannelPayload,
    args: {
      channelId: t.arg.id({ required: true }),
      secret: t.arg({ type: 'JSON', required: true }),
    },
    resolve: (_, { channelId, secret }, ctx) => {
      const channel = mustGet(ctx.data.channels, channelId, 'Channel');
      const v = validate(z.record(z.string(), z.unknown()), secret, ['secret']);
      if (!v.ok) return failed('channel', v.errors);
      // The stub keeps only the flag; secrets are never stored in or returned from the API.
      channel.hasSecret = true;
      return done('channel', channel);
    },
  }),
  testChannel: t.field({
    authScopes: { developer: true },
    type: ChannelTestResult,
    args: { id: t.arg.id({ required: true }) },
    resolve: (_, { id }, ctx) => {
      const channel = mustGet(ctx.data.channels, id, 'Channel');
      return channel.hasSecret
        ? { ok: true, latencyMs: 42, errorCode: null, message: null }
        : { ok: false, latencyMs: null, errorCode: 'CHANNEL_AUTH', message: 'No secret is set' };
    },
  }),
}));
