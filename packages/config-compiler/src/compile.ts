import { type TransactionRunner, withTenant } from '@spur/db';
import {
  channel,
  codeList,
  codeListEntry,
  envelopeProfile,
  grammar,
  mapping,
  mappingVersion,
  partner,
  partnerGroup,
  partnerGroupMember,
  partnerIdentifier,
  route,
  routeInbound,
  routeOutbound,
  tenant,
  translationRule,
} from '@spur/db/schema';
import { SpurError, type TenantSettings, tenantSettingsSchema } from '@spur/domain';
import type { Clock, CompiledConfig } from '@spur/ports';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';
import { assembleConfig, type ConfigRows, hookMappingCodes } from './assemble.ts';

/**
 * Reads one tenant's configuration inside `withTenant` (REQ-DB-001) and compiles it into a
 * canonical `CompiledConfig` (REQ-ARC-006). Every query also filters on the tenant id, so the
 * result holds only that tenant's rows and the shared grammar packs even without RLS.
 *
 * Read: active partners with identifiers and group memberships, partner groups, envelope
 * profiles, published grammars (tenant and shared), active translation rules with the
 * published versions of their mappings, the mappings hook references name by code with their
 * published versions (SPEC-Q-385), code lists with entries, active channels (`secret_ref`
 * only, REQ-DB-006) and active routes with their legs. Not read: users, memberships, API keys,
 * audit events, config bundles, drafts and inactive rows.
 */
export async function compileTenantConfig(
  db: TransactionRunner,
  tenantId: string,
  clock: Clock,
): Promise<CompiledConfig> {
  const t = tenantId.toLowerCase();
  let settings: TenantSettings = {};
  const rows = await withTenant(db, tenantId, async (tx): Promise<ConfigRows> => {
    // CR-032: the tenant's own settings, for the acknowledgement deadline fallback.
    const [own] = await tx
      .select({ settings: tenant.settings })
      .from(tenant)
      .where(eq(tenant.id, t));
    settings = parseTenantSettings(own?.settings);
    const partners = await tx
      .select()
      .from(partner)
      .where(and(eq(partner.tenantId, t), eq(partner.active, true)));
    const identifiers = await tx
      .select()
      .from(partnerIdentifier)
      .where(eq(partnerIdentifier.tenantId, t));
    const groups = await tx.select().from(partnerGroup).where(eq(partnerGroup.tenantId, t));
    const groupMembers = await tx
      .select()
      .from(partnerGroupMember)
      .where(eq(partnerGroupMember.tenantId, t));
    const envelopeProfiles = await tx
      .select()
      .from(envelopeProfile)
      .where(eq(envelopeProfile.tenantId, t));
    const grammars = await tx
      .select()
      .from(grammar)
      .where(
        and(eq(grammar.status, 'published'), or(eq(grammar.tenantId, t), isNull(grammar.tenantId))),
      );
    const rules = await tx
      .select()
      .from(translationRule)
      .where(and(eq(translationRule.tenantId, t), eq(translationRule.active, true)));
    const codeLists = await tx.select().from(codeList).where(eq(codeList.tenantId, t));
    const codeListEntries = await tx
      .select()
      .from(codeListEntry)
      .where(eq(codeListEntry.tenantId, t));
    const channels = await tx
      .select()
      .from(channel)
      .where(and(eq(channel.tenantId, t), eq(channel.active, true)));
    const routes = await tx
      .select()
      .from(route)
      .where(and(eq(route.tenantId, t), eq(route.active, true)));
    const routeIds = routes.map((r) => r.id);
    const inbound =
      routeIds.length === 0
        ? []
        : await tx
            .select()
            .from(routeInbound)
            .where(and(eq(routeInbound.tenantId, t), inArray(routeInbound.routeId, routeIds)));
    const outbound =
      routeIds.length === 0
        ? []
        : await tx
            .select()
            .from(routeOutbound)
            .where(and(eq(routeOutbound.tenantId, t), inArray(routeOutbound.routeId, routeIds)));
    // SPEC-Q-385: the rules' mappings and the mappings hook references name, by code.
    const ruleMappingIds = [...new Set(rules.map((r) => r.mappingId))];
    const hookCodes = hookMappingCodes({ channels, routes, envelopeProfiles });
    const mappings =
      ruleMappingIds.length === 0 && hookCodes.length === 0
        ? []
        : await tx
            .select()
            .from(mapping)
            .where(
              and(
                eq(mapping.tenantId, t),
                or(
                  ruleMappingIds.length === 0 ? undefined : inArray(mapping.id, ruleMappingIds),
                  hookCodes.length === 0 ? undefined : inArray(mapping.code, hookCodes),
                ),
              ),
            );
    const mappingIds = mappings.map((m) => m.id);
    const publishedVersions =
      mappingIds.length === 0
        ? []
        : await tx
            .select()
            .from(mappingVersion)
            .where(
              and(
                eq(mappingVersion.tenantId, t),
                eq(mappingVersion.status, 'published'),
                inArray(mappingVersion.mappingId, mappingIds),
              ),
            );
    return {
      partners,
      identifiers,
      groups,
      groupMembers,
      envelopeProfiles,
      grammars,
      mappings,
      publishedVersions,
      rules,
      codeLists,
      codeListEntries,
      channels,
      routes,
      inbound,
      outbound,
    };
  });
  return assembleConfig(t, rows, clock, settings);
}

function parseTenantSettings(value: unknown): TenantSettings {
  if (value === undefined) return {};
  const parsed = tenantSettingsSchema.safeParse(value);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'The tenant settings are not valid', {
      details: { issues: parsed.error.issues.map((i) => i.path.join('.') || '(root)') },
    });
  }
  return parsed.data;
}
