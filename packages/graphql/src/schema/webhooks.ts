import { WEBHOOK_EVENT_TYPES, WEBHOOK_LIMITS, type WebhookSubscription } from '@spur/domain';
import { z } from 'zod';
import { recordAudit } from '../audit.ts';
import type { SpurContext } from '../builder.ts';
import { builder } from '../builder.ts';
import type { WebhookSubscriptionRec } from '../records.ts';
import type { SourceResult } from '../sources/index.ts';
import { toWebhookRec } from '../webhooks.ts';
import {
  compact,
  connectionOf,
  DeletePayload,
  idSchema,
  notFound,
  page,
  pageArgs,
  UserError,
  type UserErrorShape,
  validate,
  vocabEnum,
} from './common.ts';

// Event webhook subscriptions (REQ-API-016, CR-092). Admin only (section 15). The URL is written
// once and never returned; the signing secret is returned only by `rotateWebhookSecret`.

const WebhookEventTypeEnum = vocabEnum('WebhookEventType', WEBHOOK_EVENT_TYPES);

const WebhookSubscriptionRef = builder
  .objectRef<WebhookSubscriptionRec>('WebhookSubscription')
  .implement({
    fields: (t) => ({
      id: t.exposeID('id'),
      name: t.exposeString('name'),
      events: t.expose('events', { type: [WebhookEventTypeEnum] }),
      partnerIds: t.exposeIDList('partnerIds', { nullable: true }),
      messageTypes: t.exposeStringList('messageTypes', { nullable: true }),
      includeTest: t.exposeBoolean('includeTest'),
      active: t.exposeBoolean('active'),
      urlSet: t.exposeBoolean('urlSet', {
        description: 'True when a URL is stored. The URL is never returned.',
      }),
      rotationEndsAt: t.expose('rotationEndsAt', {
        type: 'DateTime',
        nullable: true,
        description: 'When a rotation is in progress, until when the old secret still signs.',
      }),
    }),
  });

interface WebhookDeliveryRec {
  id: string;
  at: string;
  attempt: number;
  events: number;
  status: number | null;
  outcome: string;
  error: string | null;
}

const WebhookDeliveryRef = builder.objectRef<WebhookDeliveryRec>('WebhookDelivery').implement({
  fields: (t) => ({
    id: t.exposeID('id'),
    at: t.expose('at', { type: 'DateTime' }),
    attempt: t.exposeInt('attempt'),
    events: t.exposeInt('events'),
    status: t.exposeInt('status', {
      nullable: true,
      description: 'HTTP status, or null when no response arrived.',
    }),
    outcome: t.exposeString('outcome', {
      description: 'delivered, retrying, failed or refused.',
    }),
    error: t.exposeString('error', {
      nullable: true,
      description: 'A typed error code, never a response body.',
    }),
  }),
});

const WebhookSubscriptionInput = builder.inputType('WebhookSubscriptionInput', {
  fields: (t) => ({
    id: t.id(),
    name: t.string({ required: true }),
    events: t.field({ type: [WebhookEventTypeEnum], required: true }),
    partnerIds: t.idList(),
    messageTypes: t.stringList(),
    includeTest: t.boolean(),
    active: t.boolean(),
  }),
});

interface SubscriptionShape {
  subscription: WebhookSubscriptionRec | null;
  errors: UserErrorShape[];
}

const WebhookSubscriptionPayload = builder
  .objectRef<SubscriptionShape>('WebhookSubscriptionPayload')
  .implement({
    fields: (t) => ({
      subscription: t.field({
        type: WebhookSubscriptionRef,
        nullable: true,
        resolve: (p) => p.subscription,
      }),
      errors: t.field({ type: [UserError], resolve: (p) => p.errors }),
    }),
  });

const WebhookSecretPayload = builder
  .objectRef<SubscriptionShape & { secret: string | null }>('WebhookSecretPayload')
  .implement({
    description: 'The signing secret, shown only in this response (like an API key, REQ-SEC-005).',
    fields: (t) => ({
      subscription: t.field({
        type: WebhookSubscriptionRef,
        nullable: true,
        resolve: (p) => p.subscription,
      }),
      secret: t.exposeString('secret', { nullable: true }),
      errors: t.field({ type: [UserError], resolve: (p) => p.errors }),
    }),
  });

const subscriptionInputSchema = z.strictObject({
  id: idSchema.optional(),
  name: z.string(),
  events: z.array(z.enum(WEBHOOK_EVENT_TYPES)),
  partnerIds: z.array(idSchema).optional(),
  messageTypes: z.array(z.string()).optional(),
  includeTest: z.boolean().optional(),
  active: z.boolean().optional(),
});

// Attacker-controlled: an http(s) URL without credentials, bounded in length. The source refuses
// http under runtime `aws` and literal internal addresses; WP-813 checks REQ-SEC-012 again at
// connect time. Messages never echo the value.
const webhookUrlSchema = z
  .string()
  .max(WEBHOOK_LIMITS.urlLength, `Must be at most ${WEBHOOK_LIMITS.urlLength} characters`)
  .refine((value) => URL.canParse(value), { message: 'Must be a URL', abort: true })
  .refine((value) => /^https?:$/.test(new URL(value).protocol), {
    message: 'Must be an http or https URL',
    abort: true,
  })
  .refine((value) => {
    const url = new URL(value);
    return url.username === '' && url.password === '';
  }, 'Must not contain credentials');

const idError = (field: string): UserErrorShape => ({
  field: [field],
  code: 'CONFIG_INVALID',
  message: 'Must be a UUID',
});

const shape = (ctx: SpurContext, result: SourceResult<WebhookSubscription>): SubscriptionShape =>
  'ok' in result
    ? { subscription: toWebhookRec(result.ok, ctx.clock.now()), errors: [] }
    : { subscription: null, errors: result.errors };

const failed = (errors: UserErrorShape[]): SubscriptionShape => ({ subscription: null, errors });

builder.queryFields((t) => ({
  webhookSubscriptions: t.field({
    description: 'Admin.',
    authScopes: { admin: true },
    type: [WebhookSubscriptionRef],
    resolve: async (_, __, ctx) =>
      (await ctx.sources.webhooks.list()).map((s) => toWebhookRec(s, ctx.clock.now())),
  }),
  webhookDeliveries: t.field({
    description: 'Admin. Newest first; kept 7 days.',
    authScopes: { admin: true },
    type: connectionOf(WebhookDeliveryRef),
    args: { subscriptionId: t.arg.id({ required: true }), ...pageArgs() },
    resolve: async (_, { subscriptionId, ...args }, ctx) => {
      const id = String(subscriptionId);
      const subs = await ctx.sources.webhooks.list();
      if (!subs.some((s) => s.id === id)) throw notFound('WebhookSubscription', id);
      // WP-813 reads the delivery log; until then there is none.
      return page<WebhookDeliveryRec>(args, []);
    },
  }),
}));

builder.mutationFields((t) => ({
  upsertWebhookSubscription: t.field({
    description: 'Admin. Creates a subscription (no id) or replaces its settings.',
    authScopes: { admin: true },
    type: WebhookSubscriptionPayload,
    args: { input: t.arg({ type: WebhookSubscriptionInput, required: true }) },
    resolve: async (_, { input }, ctx) => {
      const checked = validate(subscriptionInputSchema, compact({ ...input }), ['input']);
      if (!checked.ok) return failed(checked.errors);
      return shape(ctx, await ctx.sources.webhooks.upsert(checked.value, recordAudit(ctx)));
    },
  }),
  setWebhookUrl: t.field({
    description: 'Stores the URL in the SecretStore; https under runtime aws.',
    authScopes: { admin: true },
    type: WebhookSubscriptionPayload,
    args: { id: t.arg.id({ required: true }), url: t.arg.string({ required: true }) },
    resolve: async (_, { id, url }, ctx) => {
      if (!idSchema.safeParse(id).success) return failed([idError('id')]);
      const checked = validate(webhookUrlSchema, url, ['url']);
      if (!checked.ok) return failed(checked.errors);
      return shape(
        ctx,
        await ctx.sources.webhooks.setUrl(String(id), checked.value, recordAudit(ctx)),
      );
    },
  }),
  rotateWebhookSecret: t.field({
    description: 'Creates a new signing secret; the old one keeps signing for 24 hours.',
    authScopes: { admin: true },
    type: WebhookSecretPayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      if (!idSchema.safeParse(id).success) return { ...failed([idError('id')]), secret: null };
      const result = await ctx.sources.webhooks.rotateSecret(String(id), recordAudit(ctx));
      if ('errors' in result) return { ...failed(result.errors), secret: null };
      return {
        subscription: toWebhookRec(result.ok.subscription, ctx.clock.now()),
        secret: result.ok.secret,
        errors: [],
      };
    },
  }),
  deleteWebhookSubscription: t.field({
    description: 'Deletes the subscription and its secrets (CR-088).',
    authScopes: { admin: true },
    type: DeletePayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      if (!idSchema.safeParse(id).success) return { deletedId: null, errors: [idError('id')] };
      const result = await ctx.sources.webhooks.delete(String(id), recordAudit(ctx));
      return 'errors' in result
        ? { deletedId: null, errors: result.errors }
        : { deletedId: result.ok.id, errors: [] };
    },
  }),
  sendTestWebhook: t.field({
    description: 'Queues one test event to the subscription.',
    authScopes: { admin: true },
    type: WebhookSubscriptionPayload,
    args: { id: t.arg.id({ required: true }) },
    resolve: async (_, { id }, ctx) => {
      if (!idSchema.safeParse(id).success) return failed([idError('id')]);
      return shape(ctx, await ctx.sources.webhooks.sendTest(String(id)));
    },
  }),
}));
