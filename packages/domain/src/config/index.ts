import type { z } from 'zod';
import { channelSettingsBaseSchema } from './channel.ts';
import { envelopeProfileSettingsSchema } from './envelope.ts';
import {
  auditEventImageSchema,
  codeListEntryValuesSchema,
  configBundleManifestSchema,
  grammarBodyBaseSchema,
  mappingTestCaseCtxFixtureSchema,
} from './misc.ts';
import { membershipScopeSchema, partnerAttributesSchema } from './partner.ts';
import { mergePolicySchema, routeSettingsSchema } from './route.ts';
import { tenantSettingsSchema } from './tenant.ts';

export * from './bundle-archive.ts';
export * from './channel.ts';
export * from './envelope.ts';
export * from './hooks.ts';
export * from './json.ts';
export * from './misc.ts';
export * from './partner.ts';
export * from './route.ts';
export * from './secrets.ts';
export * from './tenant.ts';
export * from './webhooks.ts';

/** The schema for every `jsonb` column in section 7, keyed `table.column` (REQ-DB-004). */
export const JSONB_COLUMN_SCHEMAS = {
  'tenant.settings': tenantSettingsSchema,
  'membership.scope': membershipScopeSchema,
  'partner.attributes': partnerAttributesSchema,
  'envelope_profile.settings': envelopeProfileSettingsSchema,
  'grammar.body': grammarBodyBaseSchema,
  'mapping_test_case.ctx_fixture': mappingTestCaseCtxFixtureSchema,
  'code_list_entry.values': codeListEntryValuesSchema,
  'channel.settings': channelSettingsBaseSchema,
  'route.settings': routeSettingsSchema,
  'route_outbound.merge_policy': mergePolicySchema,
  'audit_event.before': auditEventImageSchema,
  'audit_event.after': auditEventImageSchema,
  'config_bundle.manifest': configBundleManifestSchema,
} as const satisfies Record<string, z.ZodType>;

export type JsonbColumn = keyof typeof JSONB_COLUMN_SCHEMAS;
