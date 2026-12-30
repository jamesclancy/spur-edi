import { idSchema, isSecretKey, redactSecrets } from '@spur/domain';
import { desc, eq, getTableColumns, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  channel,
  codeList,
  codeListEntry,
  configBundle,
  envelopeProfile,
  grammar,
  mapping,
  mappingTestCase,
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
} from '../../schema/index.ts';
import { lockConfig } from '../config-lock.ts';
import type { TenantTx } from '../tenant.ts';

// Config bundle repository (WP-522, section 7 `config_bundle`, Q-076). Every call runs in a
// `withTenant` transaction, so row-level security limits it to the caller's tenant
// (REQ-SEC-001). `readConfig` turns the tenant's configuration into plain records keyed by entity
// code, with references between them as codes: no tenant-specific id, no secret value or
// `secret_ref`, no user, key, audit or tracking data (REQ-SEC-003, REQ-DB-006).

export interface ConfigBundleRow {
  id: string;
  version: number;
  manifest: Record<string, unknown>;
  blobKey: string;
  sourceEnv: string;
  createdBy: string;
  createdAt: Date;
}

/** What to export: everything, or the listed ids per entity type (`ConfigScopeInput`). */
export interface BundleScope {
  all: boolean;
  partnerIds: readonly string[];
  channelIds: readonly string[];
  routeIds: readonly string[];
  ruleIds: readonly string[];
  grammarIds: readonly string[];
  mappingIds: readonly string[];
  codeListIds: readonly string[];
}

export type BundleScopeField = Exclude<keyof BundleScope, 'all'>;

/** One exported entity: its code and its fields, references as codes. */
export type BundleEntity = { code: string } & Record<string, unknown>;

/** The entity types of a bundle, in file order (Q-076 point 1). */
export const BUNDLE_ENTITY_TYPES = [
  'partners',
  'partnerGroups',
  'envelopeProfiles',
  'channels',
  'routes',
  'rules',
  'grammars',
  'mappings',
  'codeLists',
] as const;
export type BundleEntityType = (typeof BUNDLE_ENTITY_TYPES)[number];

/** The exported records of each entity type, each list sorted by code. */
export type BundleEntities = Record<BundleEntityType, BundleEntity[]>;

/** Row ids of every entity of the tenant (not only the scoped ones), by type and code. */
export type BundleIds = Record<BundleEntityType, Map<string, string>>;

export type ReadConfigResult =
  | {
      ok: true;
      tenantSlug: string;
      entities: BundleEntities;
      ids: BundleIds;
      /**
       * WP-522b: codes of exported partners whose acknowledgement leg id names no leg of the
       * tenant; they are exported without the leg, so the acknowledgement goes to the reply leg.
       */
      danglingAckLegs: string[];
      /**
       * CR-087: codes of archived entities, which `entities` leaves out and `ids` still maps
       * (under any unarchived entity of the same code), so an import that names one restores it.
       * Absent means none.
       */
      archived?: Record<BundleEntityType, Set<string>>;
    }
  /** Scope ids that are not entities of the tenant, per scope field. */
  | { ok: false; missing: { field: BundleScopeField; ids: string[] }[] };

export interface BundlesRepository {
  /** The tenant's bundles, newest version first. */
  list(tx: TenantTx): Promise<ConfigBundleRow[]>;
  get(tx: TenantTx, id: string): Promise<ConfigBundleRow | null>;
  /**
   * The next bundle version of the tenant. Takes a per-tenant transaction lock first, so two
   * exports of one tenant never get the same version.
   */
  nextVersion(tx: TenantTx, tenantId: string): Promise<number>;
  insert(tx: TenantTx, tenantId: string, row: ConfigBundleRow): Promise<ConfigBundleRow>;
  /**
   * Serializes config imports of a tenant: takes a per-tenant transaction lock, so two applies
   * never both pass the diff-hash check against the same configuration.
   */
  lockImport(tx: TenantTx, tenantId: string): Promise<void>;
  /** The scoped configuration as bundle records (Q-076), or the scope ids that do not exist. */
  readConfig(tx: TenantTx, tenantId: string, scope: BundleScope): Promise<ReadConfigResult>;
}

/** Namespace of the per-tenant advisory lock that serializes bundle versions. */
export const BUNDLE_LOCK_NAMESPACE = 'spur:config-bundle:';

const bundleRow = z.object({
  id: z.string(),
  version: z.number().int(),
  manifest: z.record(z.string(), z.unknown()),
  blobKey: z.string(),
  sourceEnv: z.string(),
  createdBy: z.string(),
  createdAt: z.date(),
});

const bundleColumns = {
  id: configBundle.id,
  version: configBundle.version,
  manifest: configBundle.manifest,
  blobKey: configBundle.blobKey,
  sourceEnv: configBundle.sourceEnv,
  createdBy: configBundle.createdBy,
  createdAt: configBundle.createdAt,
};

export function createBundlesRepository(): BundlesRepository {
  return {
    async list(tx) {
      const rows = await tx
        .select(bundleColumns)
        .from(configBundle)
        .orderBy(desc(configBundle.version), desc(configBundle.id));
      return rows.map((r) => bundleRow.parse(r));
    },
    async get(tx, id) {
      if (!idSchema.safeParse(id).success) return null;
      const [row] = await tx
        .select(bundleColumns)
        .from(configBundle)
        .where(eq(configBundle.id, id));
      return row === undefined ? null : bundleRow.parse(row);
    },
    async nextVersion(tx, tenantId) {
      const key = BUNDLE_LOCK_NAMESPACE + tenantId.toLowerCase();
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      const [row] = await tx
        .select({ max: sql<number | null>`max(${configBundle.version})` })
        .from(configBundle);
      return (row?.max ?? 0) + 1;
    },
    async insert(tx, tenantId, row) {
      const [inserted] = await tx
        .insert(configBundle)
        .values({ ...row, tenantId })
        .returning(bundleColumns);
      return bundleRow.parse(inserted);
    },
    lockImport: lockConfig,
    readConfig,
  };
}

/** A partner, group or other reference by code; null when the column is null. */
type CodeOf = (id: string | null) => string | null;
const codeMap = (rows: readonly { id: string; code: string }[]): CodeOf => {
  const map = new Map(rows.map((r) => [r.id, r.code]));
  return (id) => (id === null ? null : (map.get(id) ?? null));
};

const byCode = (a: { code: string }, b: { code: string }) =>
  a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** JSON text with object keys sorted, to order entities that share a natural key. */
function stableText(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => byText(a, b)),
        )
      : v,
  );
}

/**
 * Unique codes for entities whose natural key may repeat (partner groups, envelope profiles,
 * rules): sorted by key, then by content; the second and later get `~2`, `~3`, ... appended.
 * Returns the entities with final codes and a map from row id to that code.
 */
// SPEC-Q-215: section 7 gives these tables no unique code; this is the conservative key.
function uniqueCodes<T extends { code: string }>(
  items: readonly { id: string; entity: T }[],
): { entities: T[]; codeOf: CodeOf; idOf: Map<string, string> } {
  const sorted = [...items].sort(
    (a, b) => byCode(a.entity, b.entity) || byText(stableText(a.entity), stableText(b.entity)),
  );
  const seen = new Map<string, number>();
  const ids = new Map<string, string>();
  const entities = sorted.map(({ id, entity }) => {
    const n = (seen.get(entity.code) ?? 0) + 1;
    seen.set(entity.code, n);
    const code = n === 1 ? entity.code : `${entity.code}~${n}`;
    ids.set(id, code);
    return { ...entity, code };
  });
  return {
    entities,
    codeOf: (id) => (id === null ? null : (ids.get(id) ?? null)),
    idOf: new Map([...ids].map(([id, code]) => [code, id])),
  };
}

const { secretRef: _secretRef, ...channelColumns } = getTableColumns(channel);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** A trailing `Ref` (`recipientReferenceRef`, `secret_ref`): the key holds a SecretStore reference. */
const REF_SUFFIX = /_?ref$/i;

/**
 * A settings key a bundle never carries: one that names a secret, with or without a `Ref`
 * suffix, or a `*Ref` key holding a string (a SecretStore reference, Q-199).
 */
export const isSecretSettingsKey = (key: string, item: unknown): boolean =>
  isSecretKey(key) ||
  isSecretKey(key.replace(REF_SUFFIX, '')) ||
  (REF_SUFFIX.test(key) && typeof item === 'string');

/**
 * Settings JSON as exported (REQ-SEC-003, REQ-DB-006, Q-076): every isSecretSettingsKey key is
 * removed at every level. The target keeps its own references on import (`withStoredSecrets`).
 */
export function settingsImage(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(settingsImage);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => !isSecretSettingsKey(key, item))
      .map(([key, item]) => [key, settingsImage(item)]),
  );
}

/**
 * Imported settings with the target's own secret keys put back (Q-076 point 1): the import
 * never takes a secret from a bundle, and a secret key the bundle lacks stays as it is in the
 * target. Objects are merged key by key at every level; arrays are taken from the import.
 */
export function withStoredSecrets(imported: unknown, stored: unknown): unknown {
  if (!isPlainObject(imported) || !isPlainObject(stored)) return imported;
  const out: Record<string, unknown> = { ...imported };
  for (const [key, item] of Object.entries(stored)) {
    if (isSecretSettingsKey(key, item)) out[key] = item;
    else if (isPlainObject(item) && isPlainObject(out[key])) {
      out[key] = withStoredSecrets(out[key], item);
    }
  }
  return out;
}

/** WP-522b: a bundle names a partner's acknowledgement leg by route code and `seq`. */
export interface PortableLeg {
  route: string;
  seq: number;
}

/** The `acknowledgement` object of partner attributes, if there is one. */
export const acknowledgementOf = (attributes: unknown): Record<string, unknown> | undefined =>
  isPlainObject(attributes) && isPlainObject(attributes.acknowledgement)
    ? attributes.acknowledgement
    : undefined;

/** The stored `acknowledgement.outboundLegId` of partner attributes, if there is one. */
export const ackLegIdOf = (attributes: unknown): string | undefined => {
  const legId = acknowledgementOf(attributes)?.outboundLegId;
  return typeof legId === 'string' ? legId : undefined;
};

/**
 * Partner attributes as exported (WP-522b, Q-338): `acknowledgement.outboundLegId`, a
 * tenant-specific id, is replaced by `acknowledgement.outboundLeg: { route, seq }`. A leg id that
 * `legOf` does not know is left out, and `dangling` says so.
 */
export function ackLegImage(
  attributes: unknown,
  legOf: (legId: string) => PortableLeg | undefined,
): { attributes: unknown; dangling: boolean } {
  const legId = ackLegIdOf(attributes);
  const ack = acknowledgementOf(attributes);
  if (legId === undefined || ack === undefined) return { attributes, dangling: false };
  const { outboundLegId: _id, ...rest } = ack;
  const leg = legOf(legId);
  return {
    attributes: {
      ...(attributes as Record<string, unknown>),
      acknowledgement: leg === undefined ? rest : { ...rest, outboundLeg: leg },
    },
    dangling: leg === undefined,
  };
}

async function readConfig(
  tx: TenantTx,
  tenantId: string,
  scope: BundleScope,
): Promise<ReadConfigResult> {
  const [tenantRow] = await tx.select({ slug: tenant.slug }).from(tenant);
  // One query at a time: the transaction holds a single connection.
  const partners = await tx.select().from(partner);
  const identifiers = await tx.select().from(partnerIdentifier);
  const groups = await tx.select().from(partnerGroup);
  const groupMembers = await tx.select().from(partnerGroupMember);
  const profiles = await tx.select().from(envelopeProfile);
  // REQ-DB-006: `secret_ref` is never even read.
  const channels = await tx.select(channelColumns).from(channel);
  const routes = await tx.select().from(route);
  const inbound = await tx.select().from(routeInbound);
  const outbound = await tx.select().from(routeOutbound);
  const rules = await tx.select().from(translationRule);
  // Shared packs are visible too; they are referenced, never exported.
  const grammars = await tx.select().from(grammar);
  const mappings = await tx.select().from(mapping);
  const versions = await tx
    .select()
    .from(mappingVersion)
    .where(eq(mappingVersion.status, 'published'));
  const testCases = await tx.select().from(mappingTestCase);
  const lists = await tx.select().from(codeList);
  const entries = await tx.select().from(codeListEntry);
  const tenantGrammars = grammars.filter((g) => g.tenantId === tenantId.toLowerCase());
  // CR-087: archived entities are left out of the bundle; `ids` still knows them.
  const live = <R extends { archivedAt?: Date | null }>(rows: readonly R[]) =>
    rows.filter((r) => r.archivedAt == null);
  const gone = <R extends { archivedAt?: Date | null }>(rows: readonly R[]) =>
    rows.filter((r) => r.archivedAt != null);

  // Scope ids must name entities of this tenant (REQ-SEC-001): RLS hides any other tenant's.
  const missing: { field: BundleScopeField; ids: string[] }[] = [];
  const pick = <R extends { id: string }>(field: BundleScopeField, rows: readonly R[]): R[] => {
    if (scope.all) return [...rows];
    const wanted = new Set(scope[field]);
    const found = rows.filter((r) => wanted.has(r.id));
    const absent = [...wanted].filter((id) => !found.some((r) => r.id === id));
    if (absent.length > 0) missing.push({ field, ids: absent.sort(byText) });
    return found;
  };
  const scopedPartners = pick('partnerIds', live(partners));
  let scopedChannels = pick('channelIds', live(channels));
  let scopedRoutes = pick('routeIds', live(routes));
  const scopedRules = pick('ruleIds', live(rules));
  const scopedGrammars = pick('grammarIds', live(tenantGrammars));
  const scopedMappings = pick('mappingIds', live(mappings));
  const scopedLists = pick('codeListIds', live(lists));
  if (missing.length > 0) return { ok: false, missing };

  // WP-522b: a partner's acknowledgement leg travels as `{ route, seq }`.
  const routeCodeOf = codeMap(routes);
  const legById = new Map(outbound.map((l) => [l.id, l]));
  const portableLeg = (legId: string): PortableLeg | undefined => {
    const leg = legById.get(legId);
    const code = leg === undefined ? null : routeCodeOf(leg.routeId);
    return leg === undefined || code === null ? undefined : { route: code, seq: leg.seq };
  };
  if (!scope.all) {
    // SPEC-Q-380: a selected partner brings the route of its acknowledgement leg, and that route
    // the channels its legs name, so the bundle resolves in an empty tenant (WP-522b AC6).
    const routeIds = new Set(scopedRoutes.map((r) => r.id));
    const channelIds = new Set(scopedChannels.map((c) => c.id));
    for (const p of scopedPartners) {
      const legId = ackLegIdOf(p.attributes);
      const leg = legId === undefined ? undefined : legById.get(legId);
      if (leg === undefined || routeIds.has(leg.routeId)) continue;
      routeIds.add(leg.routeId);
      for (const l of [...inbound, ...outbound]) {
        if (l.routeId === leg.routeId) channelIds.add(l.channelId);
      }
    }
    scopedRoutes = live(routes).filter((r) => routeIds.has(r.id));
    scopedChannels = live(channels).filter((c) => channelIds.has(c.id));
  }
  const danglingAckLegs: string[] = [];

  const partnerCode = codeMap(partners);
  const channelCode = codeMap(channels);
  const mappingCode = codeMap(mappings);
  const versionNo = new Map(versions.map((v) => [v.id, v.version]));
  const versionOf = (id: string | null) => (id === null ? null : (versionNo.get(id) ?? null));

  // Partner groups and tenant-wide envelope profiles come only with `all` (SPEC-Q-215).
  const groupItems = (rows: typeof groups) =>
    rows.map((g) => ({
      id: g.id,
      entity: {
        code: g.code,
        name: g.name,
        members: groupMembers
          .filter((m) => m.groupId === g.id)
          .map((m) => partnerCode(m.partnerId) ?? '')
          .sort(byText),
      },
    }));
  const group = uniqueCodes(groupItems(live(groups)));
  const partnerIds = new Set(scopedPartners.map((p) => p.id));
  const profileItems = (rows: typeof profiles) =>
    rows.map((e) => ({
      id: e.id,
      entity: {
        code: `${partnerCode(e.partnerId) ?? '*'}/${e.editype}`,
        partner: partnerCode(e.partnerId),
        editype: e.editype,
        settings: settingsImage(e.settings),
      },
    }));
  const profile = uniqueCodes(profileItems(live(profiles)));
  const profileIds = new Set(
    live(profiles)
      .filter((e) => scope.all || (e.partnerId !== null && partnerIds.has(e.partnerId)))
      .map((e) => profile.codeOf(e.id)),
  );
  const ruleItems = (rows: typeof rules) =>
    rows.map((r) => {
      const refs = {
        fromPartner: partnerCode(r.fromPartnerId),
        fromGroup: group.codeOf(r.fromGroupId),
        toPartner: partnerCode(r.toPartnerId),
        toGroup: group.codeOf(r.toGroupId),
      };
      const key = [r.fromEditype, r.fromMessageType, r.alt]
        .concat(Object.values(refs).map((c) => c ?? '*'))
        .join('/');
      return {
        id: r.id,
        entity: {
          code: key,
          fromEditype: r.fromEditype,
          fromMessageType: r.fromMessageType,
          alt: r.alt,
          ...refs,
          mapping: mappingCode(r.mappingId),
          pinnedVersion: versionOf(r.pinnedVersionId),
          priority: r.priority,
          active: r.active,
        },
      };
    });
  const rule = uniqueCodes(ruleItems(live(rules)));
  const ruleIds = new Set(scopedRules.map((r) => rule.codeOf(r.id)));
  const grammarRef = (id: string | null) => {
    const g = id === null ? undefined : grammars.find((x) => x.id === id);
    return g === undefined
      ? null
      : {
          shared: g.tenantId === null,
          editype: g.editype,
          messageType: g.messageType,
          version: g.version,
        };
  };

  const exportedAttributes = (partnerCode: string, attributes: unknown) => {
    const image = ackLegImage(redactSecrets(attributes), portableLeg);
    if (image.dangling) danglingAckLegs.push(partnerCode);
    return image.attributes;
  };

  const entities: BundleEntities = {
    partners: scopedPartners
      .map((p) => ({
        code: p.code,
        name: p.name,
        isSelf: p.isSelf,
        active: p.active,
        ackSlaMinutes: p.ackSlaMinutes,
        // Name-based guard only, as at write time (`withoutSecretKeys`).
        attributes: exportedAttributes(p.code, p.attributes),
        identifiers: identifiers
          .filter((i) => i.partnerId === p.id)
          .map((i) => ({ standard: i.standard, qualifier: i.qualifier, value: i.value }))
          .sort((a, b) => byText(stableText(a), stableText(b))),
      }))
      .sort(byCode),
    partnerGroups: scope.all ? group.entities : [],
    envelopeProfiles: profile.entities.filter((e) => profileIds.has(e.code)),
    channels: scopedChannels
      .map((c) => ({
        // REQ-SEC-003: no secret_ref; the target keeps its own channel secret (Q-076).
        code: c.code,
        name: c.name,
        direction: c.direction,
        type: c.type,
        settings: settingsImage(c.settings),
        scheduleCron: c.scheduleCron,
        timezone: c.timezone,
        filenameTemplate: c.filenameTemplate,
        archive: c.archive,
        active: c.active,
      }))
      .sort(byCode),
    routes: scopedRoutes
      .map((r) => ({
        code: r.code,
        name: r.name,
        mode: r.mode,
        active: r.active,
        settings: settingsImage(r.settings),
        inbound: inbound
          .filter((l) => l.routeId === r.id)
          .sort((a, b) => a.seq - b.seq)
          .map((l) => ({
            seq: l.seq,
            channel: channelCode(l.channelId),
            editype: l.editype,
            messageType: l.messageType,
            fixedFromPartner: partnerCode(l.fixedFromPartnerId),
            fixedToPartner: partnerCode(l.fixedToPartnerId),
            unknownPartnerPolicy: l.unknownPartnerPolicy,
          })),
        outbound: outbound
          .filter((l) => l.routeId === r.id)
          .sort((a, b) => a.seq - b.seq)
          .map((l) => ({
            seq: l.seq,
            channel: channelCode(l.channelId),
            editype: l.editype,
            messageType: l.messageType,
            toPartner: partnerCode(l.toPartnerId),
            toGroup: group.codeOf(l.toGroupId),
            testIndicator: l.testIndicator,
            envelopeProfile: profile.codeOf(l.envelopeProfileId),
            mergePolicy: settingsImage(l.mergePolicy),
          })),
      }))
      .sort(byCode),
    rules: rule.entities.filter((r) => ruleIds.has(r.code)),
    grammars: scopedGrammars
      .map((g) => ({
        code: `${g.editype}/${g.messageType}/${g.version}`,
        editype: g.editype,
        messageType: g.messageType,
        version: g.version,
        status: g.status,
        extends: grammarRef(g.extendsId),
        body: g.body,
        checksum: g.checksum,
      }))
      .sort(byCode),
    mappings: scopedMappings
      .map((m) => ({
        code: m.code,
        name: m.name,
        fromEditype: m.fromEditype,
        fromMessageType: m.fromMessageType,
        toEditype: m.toEditype,
        toMessageType: m.toMessageType,
        currentVersion: versionOf(m.currentVersionId),
        // Published versions only; `created_by` names a user and is left out.
        versions: versions
          .filter((v) => v.mappingId === m.id)
          .sort((a, b) => a.version - b.version)
          .map((v) => ({
            version: v.version,
            source: v.source,
            compiledJs: v.compiledJs,
            sourceMap: v.sourceMap,
            sdkVersion: v.sdkVersion,
            sourceHash: v.sourceHash,
            notes: v.notes,
          })),
        // Test-case metadata only: blob keys hold tenant ids and the bytes stay behind.
        testCases: testCases
          .filter((c) => c.mappingId === m.id)
          .map((c) => ({ name: c.name, ctxFixture: c.ctxFixture }))
          .sort((a, b) => byText(a.name, b.name) || byText(stableText(a), stableText(b))),
      }))
      .sort(byCode),
    codeLists: scopedLists
      .map((l) => ({
        code: l.code,
        name: l.name,
        columns: [...l.columns],
        entries: entries
          .filter((e) => e.listId === l.id)
          .map((e) => ({ key: e.key, values: e.values }))
          .sort((a, b) => byText(a.key, b.key)),
      }))
      .sort(byCode),
  };
  // SPEC-Q-217 (point 7): codes without a unique key in the database match one of their rows.
  const byId = (rows: readonly { id: string; code: string }[]) =>
    new Map(rows.map((r) => [r.code, r.id]));
  const grammarIds = (rows: typeof tenantGrammars) =>
    new Map(rows.map((g) => [`${g.editype}/${g.messageType}/${g.version}`, g.id]));
  const liveIds: BundleIds = {
    partners: byId(live(partners)),
    partnerGroups: group.idOf,
    envelopeProfiles: profile.idOf,
    channels: byId(live(channels)),
    routes: byId(live(routes)),
    rules: rule.idOf,
    grammars: grammarIds(live(tenantGrammars)),
    mappings: byId(live(mappings)),
    codeLists: byId(live(lists)),
  };
  const goneIds: BundleIds = {
    partners: byId(gone(partners)),
    partnerGroups: uniqueCodes(groupItems(gone(groups))).idOf,
    envelopeProfiles: uniqueCodes(profileItems(gone(profiles))).idOf,
    channels: byId(gone(channels)),
    routes: byId(gone(routes)),
    rules: uniqueCodes(ruleItems(gone(rules))).idOf,
    grammars: grammarIds(gone(tenantGrammars)),
    mappings: byId(gone(mappings)),
    codeLists: byId(gone(lists)),
  };
  const ids = {} as BundleIds;
  const archived = {} as Record<BundleEntityType, Set<string>>;
  for (const type of BUNDLE_ENTITY_TYPES) {
    // An unarchived entity of the same code wins (codes are free again once archived).
    ids[type] = new Map([...goneIds[type], ...liveIds[type]]);
    archived[type] = new Set([...goneIds[type].keys()].filter((c) => !liveIds[type].has(c)));
  }
  return {
    ok: true,
    tenantSlug: tenantRow?.slug ?? '',
    entities,
    ids,
    danglingAckLegs: danglingAckLegs.sort(byText),
    archived,
  };
}
