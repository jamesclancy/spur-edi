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
import {
  DEFAULT_ACK_SLA_MINUTES,
  hookReferenceSchema,
  outboundLegFiltersSchema,
  SpurError,
  type TenantSettings,
} from '@spur/domain';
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
  CompiledWebhook,
} from '@spur/ports';
import { compareStrings, configChecksum } from './canonical.ts';
import { parseCompiledConfig } from './schema.ts';

/**
 * The configuration rows of one tenant, as read by `compileTenantConfig`. The reader has
 * already dropped inactive partners, channels, routes and rules and every grammar that is not
 * published; mappings and versions are those of the rules' mappings and of the mappings hook
 * references name (`hookMappingCodes`), versions published only.
 */
/** A row of an archivable table; the reader leaves archived rows out (CR-087). */
type Live<T> = Omit<T, 'archivedAt'> & { archivedAt?: Date | null };

export interface ConfigRows {
  partners: Live<typeof partner.$inferSelect>[];
  identifiers: (typeof partnerIdentifier.$inferSelect)[];
  groups: Live<typeof partnerGroup.$inferSelect>[];
  groupMembers: (typeof partnerGroupMember.$inferSelect)[];
  envelopeProfiles: Live<typeof envelopeProfile.$inferSelect>[];
  grammars: Live<typeof grammar.$inferSelect>[];
  mappings: Live<typeof mapping.$inferSelect>[];
  publishedVersions: (typeof mappingVersion.$inferSelect)[];
  rules: Live<typeof translationRule.$inferSelect>[];
  codeLists: Live<typeof codeList.$inferSelect>[];
  codeListEntries: (typeof codeListEntry.$inferSelect)[];
  channels: Live<typeof channel.$inferSelect>[];
  routes: Live<typeof route.$inferSelect>[];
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

/** Where a hook reference was found: the entity, the setting and the mapping code it names. */
export interface HookUse {
  entity: 'channel' | 'route' | 'envelopeProfile';
  id: string;
  /** The entity's code; envelope profiles have none. */
  code?: string;
  setting: string;
  mapping: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const OVERRIDE_HOOK = 'overrideHook';
const FILENAME_HOOK = 'filenameHook';
const LEG_FILTERS = 'outboundLegFilters';

const describeUse = (use: Omit<HookUse, 'mapping'>): string =>
  use.entity === 'channel'
    ? `Channel ${use.code}`
    : use.entity === 'route'
      ? `Route ${use.code}`
      : `Envelope profile ${use.id}`;

const useDetails = (use: Omit<HookUse, 'mapping'>) => ({
  entity: use.entity,
  id: use.id,
  ...(use.code === undefined ? {} : { code: use.code }),
  setting: use.setting,
});

/**
 * Mapping codes the hook settings of these rows name, read without validation, so the reader can
 * load those mappings. `collectHookUses` validates the same settings.
 */
export function hookMappingCodes(
  rows: Pick<ConfigRows, 'channels' | 'routes' | 'envelopeProfiles'>,
): string[] {
  const code = (ref: unknown) =>
    isObject(ref) && typeof ref.mapping === 'string' ? [ref.mapping.trim()] : [];
  const settings = (value: unknown) => (isObject(value) ? value : {});
  const codes = [
    ...rows.channels
      .filter((c) => c.direction === 'out')
      .flatMap((c) => code(settings(c.settings)[FILENAME_HOOK])),
    ...rows.routes.flatMap((r) => {
      const filters = settings(r.settings)[LEG_FILTERS];
      return Array.isArray(filters) ? filters.flatMap((f) => code(settings(f).hook)) : [];
    }),
    ...rows.envelopeProfiles.flatMap((e) => code(settings(e.settings)[OVERRIDE_HOOK])),
  ];
  return [...new Set(codes)].sort(compareStrings);
}

/**
 * Every hook reference in outbound channels, routes and envelope profiles (CR-030 decision 4,
 * SPEC-Q-385, SPEC-Q-386). Inbound channels carry none: their settings schemas refuse it. A
 * malformed reference, or a leg filter whose `seq` is not an outbound leg of its route in
 * `legs`, is CONFIG_INVALID naming the entity and the setting.
 */
export function collectHookUses(
  rows: Pick<ConfigRows, 'channels' | 'routes' | 'envelopeProfiles'>,
  legs: ConfigRows['outbound'],
): HookUse[] {
  const uses: HookUse[] = [];
  const reference = (where: Omit<HookUse, 'mapping'>, value: unknown): void => {
    const parsed = hookReferenceSchema.safeParse(value);
    if (!parsed.success) {
      throw new SpurError(
        'CONFIG_INVALID',
        `${describeUse(where)} setting ${where.setting} is not a valid hook reference`,
        { details: useDetails(where) },
      );
    }
    uses.push({ ...where, mapping: parsed.data.mapping });
  };
  const settings = (value: unknown) => (isObject(value) ? value : {});

  for (const c of rows.channels) {
    const value = settings(c.settings)[FILENAME_HOOK];
    if (c.direction !== 'out' || value === undefined) continue;
    reference({ entity: 'channel', id: c.id, code: c.code, setting: FILENAME_HOOK }, value);
  }

  const legSeqs = new Map<string, Set<number>>();
  for (const leg of legs) {
    const seqs = legSeqs.get(leg.routeId) ?? new Set<number>();
    seqs.add(leg.seq);
    legSeqs.set(leg.routeId, seqs);
  }
  for (const r of rows.routes) {
    const value = settings(r.settings)[LEG_FILTERS];
    if (value === undefined) continue;
    const where = { entity: 'route', id: r.id, code: r.code, setting: LEG_FILTERS } as const;
    const parsed = outboundLegFiltersSchema.safeParse(value);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', `Route ${r.code} setting ${LEG_FILTERS} is not valid`, {
        details: useDetails(where),
      });
    }
    for (const filter of parsed.data) {
      // SPEC-Q-386: the leg is named by its seq.
      if (!legSeqs.get(r.id)?.has(filter.seq)) {
        throw new SpurError(
          'CONFIG_INVALID',
          `Route ${r.code} setting ${LEG_FILTERS} names outbound leg ${filter.seq}, which the route does not have`,
          { details: { ...useDetails(where), seq: filter.seq } },
        );
      }
      uses.push({
        ...where,
        setting: `${LEG_FILTERS}[seq=${filter.seq}].hook`,
        mapping: filter.hook.mapping,
      });
    }
  }

  for (const e of rows.envelopeProfiles) {
    const value = settings(e.settings)[OVERRIDE_HOOK];
    if (value === undefined) continue;
    reference({ entity: 'envelopeProfile', id: e.id, setting: OVERRIDE_HOOK }, value);
  }
  return uses;
}

/**
 * The latest published version of each mapping a hook names (SPEC-Q-385: hooks are not pinned).
 * A code that names no mapping of the tenant, or a mapping with no published version, is
 * CONFIG_INVALID naming the entity, the setting and the code.
 */
export function resolveHookVersions(
  uses: HookUse[],
  mappings: ConfigRows['mappings'],
  publishedVersions: ConfigRows['publishedVersions'],
): ConfigRows['publishedVersions'] {
  const byCode = new Map(mappings.map((m) => [m.code, m]));
  const latest = new Map<string, ConfigRows['publishedVersions'][number]>();
  for (const v of publishedVersions) {
    const best = latest.get(v.mappingId);
    if (best === undefined || v.version > best.version) latest.set(v.mappingId, v);
  }
  return uses.map((use) => {
    const m = byCode.get(use.mapping);
    const version = m === undefined ? undefined : latest.get(m.id);
    if (version === undefined) {
      throw new SpurError(
        'CONFIG_INVALID',
        m === undefined
          ? `${describeUse(use)} setting ${use.setting} names mapping ${use.mapping}, which does not exist`
          : `${describeUse(use)} setting ${use.setting} names mapping ${use.mapping}, which has no published version`,
        { details: { ...useDetails(use), mapping: use.mapping } },
      );
    }
    return version;
  });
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

  // SPEC-Q-385: hook mappings run their latest published version. A leg filter names a leg of
  // the route even when the leg's channel or partner is inactive (SPEC-Q-028), so the seq check
  // reads the legs before any were dropped.
  const hookVersions = resolveHookVersions(
    collectHookUses(rows, input.outbound),
    rows.mappings,
    rows.publishedVersions,
  );
  const mappingsById = new Map(rows.mappings.map((m) => [m.id, m]));
  const referenced = new Map(
    [...resolved.values(), ...hookVersions].map((v) => [v.id, v] as const),
  );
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
  // CR-042: the rules as the tenant set them, in order. CR-092: the active webhook
  // subscriptions, in order, by SecretStore ref only (REQ-ARC-006).
  const webhooks = (tenantSettings.webhooks ?? [])
    .filter((w) => w.active)
    .map(
      (w): CompiledWebhook => ({
        id: w.id,
        name: w.name,
        events: w.events,
        ...opt('partnerIds', w.partnerIds),
        ...opt('messageTypes', w.messageTypes),
        includeTest: w.includeTest,
        secretRef: w.secretRef,
      }),
    );
  const checksummed = { ...content, alertRules: tenantSettings.alertRules ?? [], webhooks };
  return parseCompiledConfig({
    ...checksummed,
    version: 0,
    checksum: configChecksum(checksummed),
    builtAt: clock.now().toISOString(),
  });
}
