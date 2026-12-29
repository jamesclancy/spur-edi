import {
  alertRulesSchema,
  channelSettingsBaseSchema,
  codeListEntryValuesSchema,
  directionSchema,
  editypeSchema,
  envelopeProfileSettingsSchema,
  grammarBodyBaseSchema,
  idSchema,
  mergePolicySchema,
  partnerAttributesSchema,
  routeSettingsSchema,
  SpurError,
  unknownPartnerPolicySchema,
  WEBHOOK_EVENT_TYPES,
  withoutSecretKeys,
} from '@spur/domain';
import type { CompiledConfig } from '@spur/ports';
import { z } from 'zod';

// Zod schema for the `CompiledConfig` port type (REQ-CON-003). The snapshot is parsed with it
// before it is published and again after it is downloaded. Objects are strict, so a field the
// port type does not name (a secret value, for one) fails, and the whole snapshot carries the
// secret-key check of REQ-DB-006.

const ref = z.string().min(1);
const int = z.int().nonnegative();

const partnerSchema = z.strictObject({
  id: ref,
  code: z.string(),
  name: z.string(),
  isSelf: z.boolean(),
  ackSlaMinutes: int,
  attributes: partnerAttributesSchema,
  identifiers: z.array(
    z.strictObject({ standard: z.string(), qualifier: z.string(), value: z.string() }),
  ),
  groupIds: z.array(ref),
});

const partnerGroupSchema = z.strictObject({
  id: ref,
  code: z.string(),
  name: z.string(),
  partnerIds: z.array(ref),
});

const channelSchema = z.strictObject({
  id: ref,
  code: z.string(),
  name: z.string(),
  direction: directionSchema,
  type: z.string().min(1),
  settings: channelSettingsBaseSchema,
  secretRef: z.string().min(1).optional(),
  scheduleCron: z.string().optional(),
  timezone: z.string().min(1),
  filenameTemplate: z.string().optional(),
  archive: z.boolean(),
});

const inboundLegSchema = z.strictObject({
  id: ref,
  channelId: ref,
  editype: editypeSchema.optional(),
  messageType: z.string().optional(),
  fixedFromPartnerId: ref.optional(),
  fixedToPartnerId: ref.optional(),
  unknownPartnerPolicy: unknownPartnerPolicySchema,
  seq: z.int(),
});

const outboundLegSchema = z.strictObject({
  id: ref,
  channelId: ref,
  editype: editypeSchema.optional(),
  messageType: z.string().optional(),
  toPartnerId: ref.optional(),
  toGroupId: ref.optional(),
  testIndicator: z.boolean().optional(),
  envelopeProfileId: ref.optional(),
  mergePolicy: mergePolicySchema,
  seq: z.int(),
});

const routeSchema = z.strictObject({
  id: ref,
  code: z.string(),
  name: z.string(),
  mode: z.enum(['translate', 'passthrough']),
  settings: routeSettingsSchema,
  inbound: z.array(inboundLegSchema),
  outbound: z.array(outboundLegSchema),
});

const translationRuleSchema = z.strictObject({
  id: ref,
  fromEditype: editypeSchema,
  fromMessageType: z.string(),
  alt: z.string(),
  fromPartnerId: ref.optional(),
  fromGroupId: ref.optional(),
  toPartnerId: ref.optional(),
  toGroupId: ref.optional(),
  mappingId: ref,
  mappingVersionId: ref,
  priority: z.int(),
});

const grammarSchema = z.strictObject({
  id: ref,
  tenantId: idSchema.optional(),
  editype: editypeSchema,
  messageType: z.string(),
  version: int,
  checksum: z.string(),
  body: grammarBodyBaseSchema,
});

const mappingBundleSchema = z.strictObject({
  mappingId: ref,
  mappingVersionId: ref,
  code: z.string(),
  version: int,
  fromEditype: editypeSchema,
  fromMessageType: z.string(),
  toEditype: editypeSchema,
  toMessageType: z.string(),
  compiledJs: z.string(),
  sourceMap: z.string().optional(),
  sdkVersion: z.string().min(1),
  sourceHash: z.string().min(1),
});

const codeListSchema = z.strictObject({
  id: ref,
  code: z.string(),
  name: z.string(),
  columns: z.array(z.string()),
  entries: z.record(z.string(), codeListEntryValuesSchema),
});

const envelopeProfileSchema = z.strictObject({
  id: ref,
  partnerId: ref.optional(),
  editype: editypeSchema,
  settings: envelopeProfileSettingsSchema,
});

// CR-092: a subscription by SecretStore ref; a URL or secret key fails the strict object.
const compiledWebhookSchema = z.strictObject({
  id: idSchema,
  name: z.string().min(1),
  events: z.array(z.enum(WEBHOOK_EVENT_TYPES)).min(1),
  partnerIds: z.array(idSchema).optional(),
  messageTypes: z.array(z.string().min(1)).optional(),
  includeTest: z.boolean(),
  secretRef: z.string().min(1),
});

export const compiledConfigSchema: z.ZodType<CompiledConfig> = withoutSecretKeys(
  z.strictObject({
    tenantId: idSchema,
    version: int,
    checksum: z.string().min(1),
    builtAt: z.iso.datetime(),
    routes: z.array(routeSchema),
    translationRules: z.array(translationRuleSchema),
    grammars: z.array(grammarSchema),
    mappingBundles: z.array(mappingBundleSchema),
    codeLists: z.array(codeListSchema),
    envelopeProfiles: z.array(envelopeProfileSchema),
    partners: z.array(partnerSchema),
    partnerGroups: z.array(partnerGroupSchema),
    channels: z.array(channelSchema),
    // CR-042: a snapshot published before alert rules existed has none.
    alertRules: alertRulesSchema.default([]),
    // CR-092: a snapshot published before webhook subscriptions existed has none.
    webhooks: z.array(compiledWebhookSchema).default([]),
  }),
);

/**
 * Parses a compiled config (REQ-CON-003). Throws CONFIG_INVALID naming the failing paths and
 * messages only: issue details never carry configuration values.
 */
export function parseCompiledConfig(input: unknown): CompiledConfig {
  const result = compiledConfigSchema.safeParse(input);
  if (!result.success) {
    const problems = result.error.issues
      .slice(0, 20)
      .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', 'Compiled config failed validation', {
      details: { problems },
    });
  }
  return result.data;
}
