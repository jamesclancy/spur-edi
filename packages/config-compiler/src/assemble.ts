import type {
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
  translationRule,
} from '@spur/db/schema';
import { DEFAULT_ACK_SLA_MINUTES, SpurError, type TenantSettings } from '@spur/domain';
import type {
  Clock,
  CompiledChannel,
  CompiledCodeList,
  CompiledConfig,
  CompiledEnvelopeProfile,
  CompiledGrammar,
  CompiledInboundLeg,
  CompiledMappingBundle,
  CompiledOutboundLeg,
  CompiledPartner,
  CompiledPartnerGroup,
  CompiledRoute,
  CompiledTranslationRule,
} from '@spur/ports';
import { compareStrings, configChecksum } from './canonical.ts';
import { parseCompiledConfig } from './schema.ts';

/**
 * The configuration rows of one tenant, as read by `compileTenantConfig`. The reader has
 * already dropped inactive partners, channels, routes and rules and every grammar that is not
 * published; mapping versions are the published versions of the rules' mappings.
 */
export interface ConfigRows {
  partners: (typeof partner.$inferSelect)[];
  identifiers: (typeof partnerIdentifier.$inferSelect)[];
  groups: (typeof partnerGroup.$inferSelect)[];
  groupMembers: (typeof partnerGroupMember.$inferSelect)[];
  envelopeProfiles: (typeof envelopeProfile.$inferSelect)[];
  grammars: (typeof grammar.$inferSelect)[];
  mappings: (typeof mapping.$inferSelect)[];
  publishedVersions: (typeof mappingVersion.$inferSelect)[];
  rules: (typeof translationRule.$inferSelect)[];
  codeLists: (typeof codeList.$inferSelect)[];
  codeListEntries: (typeof codeListEntry.$inferSelect)[];
  channels: (typeof channel.$inferSelect)[];
  routes: (typeof route.$inferSelect)[];
  inbound: (typeof routeInbound.$inferSelect)[];
  outbound: (typeof routeOutbound.$inferSelect)[];
}

/** Inbound legs store `auto` for "detect the editype" (section 8 parse, Q-011). */
export const AUTO_EDITYPE = 'auto';

// SPEC-Q-027: `route_outbound.test_indicator` is text in section 7 and a boolean in
// `CompiledOutboundLeg`; the spec names no stored values. These spellings are read, and any
// other value fails the compile with CONFIG_INVALID rather than guessing.
const TEST_INDICATOR_VALUES: Record<string, boolean> = {
  true: true,
  t: true,
  test: true,
  '1': true,
  false: false,
  f: false,
  p: false,
  production: false,
  '0': false,
};

/** `route_outbound.test_indicator` as the boolean filter of `CompiledOutboundLeg`. */
export function parseTestIndicator(value: string | null, legId: string): boolean | undefined {
  if (value === null) return undefined;
  const parsed = TEST_INDICATOR_VALUES[value.trim().toLowerCase()];
  if (parsed === undefined) {
    throw new SpurError('CONFIG_INVALID', 'Outbound leg has an unknown test indicator', {
      details: { legId },
    });
  }
  return parsed;
}

/** `null` becomes an absent property, so the canonical JSON has no `null` noise. */
const opt = <K extends string, V>(key: K, value: V | null): { [P in K]?: V } =>
  (value === null ? {} : { [key]: value }) as { [P in K]?: V };

/** Comparator on a tuple of sort keys: numbers numerically, strings by code unit. */
const byKey =
  <T>(key: (item: T) => (string | number)[]) =>
  (a: T, b: T): number => {
    const x = key(a);
    const y = key(b);
    for (let i = 0; i < x.length; i++) {
      const [p, q] = [x[i] ?? '', y[i] ?? ''];
      const order =
        typeof p === 'number' && typeof q === 'number'
          ? p - q
          : compareStrings(String(p), String(q));
      if (order !== 0) return order;
    }
    return 0;
  };

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const item of items) {
    const list = map.get(key(item));
    if (list === undefined) map.set(key(item), [item]);
    else list.push(item);
  }
  return map;
}

/**
 * Resolves each rule's mapping version (REQ-SCR-010): the pinned version when pinned, else the
 * latest published version. Only published versions are candidates, so a draft never resolves.
 */
// SPEC-Q-027: an active rule that resolves to no published version (its pin names a draft or
// another mapping's version, or its mapping has none published) fails the compile with
// CONFIG_INVALID. Dropping the rule could let a lower-priority rule match in its place.
export function resolveRuleVersions(
  rules: ConfigRows['rules'],
  publishedVersions: ConfigRows['publishedVersions'],
): Map<string, ConfigRows['publishedVersions'][number]> {
  const byId = new Map(publishedVersions.map((v) => [v.id, v]));
  const latest = new Map<string, ConfigRows['publishedVersions'][number]>();
  for (const v of publishedVersions) {
    const best = latest.get(v.mappingId);
    if (best === undefined || v.version > best.version) latest.set(v.mappingId, v);
  }
  const resolved = new Map<string, ConfigRows['publishedVersions'][number]>();
  for (const rule of rules) {
    const version =
      rule.pinnedVersionId === null ? latest.get(rule.mappingId) : byId.get(rule.pinnedVersionId);
    if (version === undefined || version.mappingId !== rule.mappingId) {
      throw new SpurError(
        'CONFIG_INVALID',
        rule.pinnedVersionId === null
          ? 'Translation rule names a mapping with no published version'
          : 'Translation rule is pinned to a version that is not a published version of its mapping',
        { details: { ruleId: rule.id, mappingId: rule.mappingId } },
      );
    }
    resolved.set(rule.id, version);
  }
  return resolved;
}

/**
 * Drops the rows that reference a partner or channel the snapshot leaves out, so no id in the
 * snapshot points at nothing. The reader keeps active partners and channels only, and foreign
 * keys guarantee the row exists, so a missing id is an inactive one. Groups are never left
 * out, so a group id that is missing means the rows are inconsistent: CONFIG_INVALID.
 */
// SPEC-Q-028: rows that reference an inactive partner or channel are dropped: envelope profiles
// of an inactive partner, inbound legs on an inactive channel or with an inactive fixed
// partner, outbound legs to an inactive channel or partner or with a dropped envelope profile,
// and rules scoped to an inactive partner. None of them can take effect while the partner or
// channel is inactive, and failing instead would block every publish of the tenant.
export function dropDanglingReferences(rows: ConfigRows): ConfigRows {
  const partnerIds = new Set(rows.partners.map((p) => p.id));
  const channelIds = new Set(rows.channels.map((c) => c.id));
  const groupIds = new Set(rows.groups.map((g) => g.id));
  const known = (ids: Set<string>, value: string | null) => value === null || ids.has(value);

  const missingGroup = (
    [
      ...rows.groupMembers.map((m) => ({ table: 'groupMembers', id: m.groupId })),
      ...rows.rules.flatMap((r) => [
        { table: 'rules', id: r.fromGroupId },
        { table: 'rules', id: r.toGroupId },
      ]),
      ...rows.outbound.map((l) => ({ table: 'outbound', id: l.toGroupId })),
    ] as { table: string; id: string | null }[]
  ).filter((ref) => !known(groupIds, ref.id));
  if (missingGroup.length > 0) {
    throw new SpurError(
      'CONFIG_INVALID',
      'Configuration references a partner group that is missing',
      {
        details: { tables: [...new Set(missingGroup.map((ref) => ref.table))].sort() },
      },
    );
  }

  const envelopeProfiles = rows.envelopeProfiles.filter((e) => known(partnerIds, e.partnerId));
  const profileIds = new Set(envelopeProfiles.map((e) => e.id));
  return {
    ...rows,
    envelopeProfiles,
    inbound: rows.inbound.filter(
      (l) =>
        channelIds.has(l.channelId) &&
        known(partnerIds, l.fixedFromPartnerId) &&
        known(partnerIds, l.fixedToPartnerId),
    ),
    outbound: rows.outbound.filter(
      (l) =>
        channelIds.has(l.channelId) &&
        known(partnerIds, l.toPartnerId) &&
        known(profileIds, l.envelopeProfileId),
    ),
    rules: rows.rules.filter(
      (r) => known(partnerIds, r.fromPartnerId) && known(partnerIds, r.toPartnerId),
    ),
  };
}

/**
 * Builds the canonical `CompiledConfig` from one tenant's rows (REQ-ARC-006): every array is
 * sorted by stable keys, the checksum covers the content, and the result is validated with its
 * Zod schema (REQ-CON-003). Rows that reference a left-out partner or channel are dropped
 * first (`dropDanglingReferences`). `version` is 0 until `ConfigSnapshots.publish` assigns one.
 */
export function assembleConfig(
  tenantId: string,
  input: ConfigRows,
  clock: Clock,
  /** The tenant's own `tenant.settings`; not in `ConfigRows`, whose entries are row lists. */
  tenantSettings: TenantSettings = {},
): CompiledConfig {
  const foreign = Object.entries(input).flatMap(([table, list]) =>
    (list as { tenantId: string | null }[])
      .filter((row) => row.tenantId !== null && row.tenantId !== tenantId)
      .map(() => table),
  );
  if (foreign.length > 0) {
    // REQ-DB-001: RLS already hides other tenants; this guards against a reader bug.
    throw new SpurError('INTERNAL', 'Config rows of another tenant reached the compiler', {
      details: { tables: [...new Set(foreign)].sort() },
    });
  }

  const rows = dropDanglingReferences(input);
  const activePartnerIds = new Set(rows.partners.map((p) => p.id));
  const members = rows.groupMembers.filter((m) => activePartnerIds.has(m.partnerId));
  const groupsByPartner = groupBy(members, (m) => m.partnerId);
  const membersByGroup = groupBy(members, (m) => m.groupId);
  const identifiersByPartner = groupBy(rows.identifiers, (i) => i.partnerId);

  const partners = rows.partners
    .map(
      (p): CompiledPartner => ({
        id: p.id,
        code: p.code,
        name: p.name,
        isSelf: p.isSelf,
        // CR-032: an empty deadline is the tenant default, then 24 hours; never empty here.
        ackSlaMinutes:
          p.ackSlaMinutes ?? tenantSettings.defaultAckSlaMinutes ?? DEFAULT_ACK_SLA_MINUTES,
        attributes: p.attributes as CompiledPartner['attributes'],
        identifiers: (identifiersByPartner.get(p.id) ?? [])
          .map((i) => ({ standard: i.standard, qualifier: i.qualifier, value: i.value }))
          .sort(byKey((i) => [i.standard, i.qualifier, i.value])),
        groupIds: (groupsByPartner.get(p.id) ?? []).map((m) => m.groupId).sort(compareStrings),
      }),
    )
    .sort(byKey((p) => [p.code, p.id]));

  const partnerGroups = rows.groups
    .map(
      (g): CompiledPartnerGroup => ({
        id: g.id,
        code: g.code,
        name: g.name,
        partnerIds: (membersByGroup.get(g.id) ?? []).map((m) => m.partnerId).sort(compareStrings),
      }),
    )
    .sort(byKey((g) => [g.code, g.id]));

  const channels = rows.channels
    .map(
      (c): CompiledChannel => ({
        id: c.id,
        code: c.code,
        name: c.name,
        direction: c.direction as CompiledChannel['direction'],
        type: c.type,
        settings: c.settings as CompiledChannel['settings'],
        // REQ-DB-006: the reference only; the compiler never reads the SecretStore.
        ...opt('secretRef', c.secretRef),
        ...opt('scheduleCron', c.scheduleCron),
        timezone: c.timezone,
        ...opt('filenameTemplate', c.filenameTemplate),
        archive: c.archive,
      }),
    )
    .sort(byKey((c) => [c.code, c.id]));

  const inboundByRoute = groupBy(rows.inbound, (l) => l.routeId);
  const outboundByRoute = groupBy(rows.outbound, (l) => l.routeId);
  const routes = rows.routes
    .map(
      (r): CompiledRoute => ({
        id: r.id,
        code: r.code,
        name: r.name,
        mode: r.mode as CompiledRoute['mode'],
        settings: r.settings as CompiledRoute['settings'],
        inbound: (inboundByRoute.get(r.id) ?? [])
          .map(
            (l): CompiledInboundLeg => ({
              id: l.id,
              channelId: l.channelId,
              ...(l.editype === AUTO_EDITYPE
                ? {}
                : { editype: l.editype as NonNullable<CompiledInboundLeg['editype']> }),
              ...opt('messageType', l.messageType),
              ...opt('fixedFromPartnerId', l.fixedFromPartnerId),
              ...opt('fixedToPartnerId', l.fixedToPartnerId),
              unknownPartnerPolicy:
                l.unknownPartnerPolicy as CompiledInboundLeg['unknownPartnerPolicy'],
              seq: l.seq,
            }),
          )
          .sort(byKey((l) => [l.seq, l.id])),
        outbound: (outboundByRoute.get(r.id) ?? [])
          .map(
            (l): CompiledOutboundLeg => ({
              id: l.id,
              channelId: l.channelId,
              ...opt('editype', l.editype as CompiledOutboundLeg['editype'] | null),
              ...opt('messageType', l.messageType),
              ...opt('toPartnerId', l.toPartnerId),
              ...opt('toGroupId', l.toGroupId),
              ...opt('testIndicator', parseTestIndicator(l.testIndicator, l.id) ?? null),
              ...opt('envelopeProfileId', l.envelopeProfileId),
              mergePolicy: l.mergePolicy as CompiledOutboundLeg['mergePolicy'],
              seq: l.seq,
            }),
          )
          .sort(byKey((l) => [l.seq, l.id])),
      }),
    )
    .sort(byKey((r) => [r.code, r.id]));

  const resolved = resolveRuleVersions(rows.rules, rows.publishedVersions);
  const translationRules = rows.rules
    .map(
      (r): CompiledTranslationRule => ({
        id: r.id,
        fromEditype: r.fromEditype as CompiledTranslationRule['fromEditype'],
        fromMessageType: r.fromMessageType,
        alt: r.alt,
        ...opt('fromPartnerId', r.fromPartnerId),
        ...opt('fromGroupId', r.fromGroupId),
        ...opt('toPartnerId', r.toPartnerId),
        ...opt('toGroupId', r.toGroupId),
        mappingId: r.mappingId,
        mappingVersionId: resolved.get(r.id)?.id ?? '',
        priority: r.priority,
      }),
    )
    .sort(byKey((r) => [r.fromEditype, r.fromMessageType, r.alt, r.id]));

  const mappingsById = new Map(rows.mappings.map((m) => [m.id, m]));
  const referenced = new Map([...resolved.values()].map((v) => [v.id, v]));
  const mappingBundles = [...referenced.values()]
    .map((v): CompiledMappingBundle => {
      const m = mappingsById.get(v.mappingId);
      if (m === undefined || v.compiledJs === null) {
        throw new SpurError('CONFIG_INVALID', 'Published mapping version has no compiled script', {
          details: { mappingId: v.mappingId, mappingVersionId: v.id },
        });
      }
      return {
        mappingId: m.id,
        mappingVersionId: v.id,
        code: m.code,
        version: v.version,
        fromEditype: m.fromEditype as CompiledMappingBundle['fromEditype'],
        fromMessageType: m.fromMessageType,
        toEditype: m.toEditype as CompiledMappingBundle['toEditype'],
        toMessageType: m.toMessageType,
        compiledJs: v.compiledJs,
        ...opt('sourceMap', v.sourceMap),
        sdkVersion: v.sdkVersion,
        sourceHash: v.sourceHash,
      };
    })
    .sort(byKey((b) => [b.code, b.version, b.mappingVersionId]));

  const grammars = rows.grammars
    .map(
      (g): CompiledGrammar => ({
        id: g.id,
        ...opt('tenantId', g.tenantId),
        editype: g.editype as CompiledGrammar['editype'],
        messageType: g.messageType,
        version: g.version,
        checksum: g.checksum,
        body: g.body as CompiledGrammar['body'],
      }),
    )
    .sort(byKey((g) => [g.editype, g.messageType, g.version, g.tenantId ?? '', g.id]));

  const entriesByList = groupBy(rows.codeListEntries, (e) => e.listId);
  const codeLists = rows.codeLists
    .map(
      (l): CompiledCodeList => ({
        id: l.id,
        code: l.code,
        name: l.name,
        columns: [...l.columns],
        entries: Object.fromEntries(
          (entriesByList.get(l.id) ?? [])
            .map((e) => [e.key, e.values] as const)
            .sort(([a], [b]) => compareStrings(a, b)),
        ) as CompiledCodeList['entries'],
      }),
    )
    .sort(byKey((l) => [l.code, l.id]));

  const envelopeProfiles = rows.envelopeProfiles
    .map(
      (e): CompiledEnvelopeProfile => ({
        id: e.id,
        ...opt('partnerId', e.partnerId),
        editype: e.editype as CompiledEnvelopeProfile['editype'],
        settings: e.settings as CompiledEnvelopeProfile['settings'],
      }),
    )
    .sort(byKey((e) => [e.editype, e.partnerId ?? '', e.id]));

  const content = {
    tenantId,
    routes,
    translationRules,
    grammars,
    mappingBundles,
    codeLists,
    envelopeProfiles,
    partners,
    partnerGroups,
    channels,
  };
  return parseCompiledConfig({
    ...content,
    version: 0,
    checksum: configChecksum(content),
    builtAt: clock.now().toISOString(),
  });
}
