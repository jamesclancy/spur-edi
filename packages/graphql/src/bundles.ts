import { createHash } from 'node:crypto';
import {
  BUNDLE_FILES,
  type BundleContent,
  type BundleEntityType,
  canonicalJson,
  SpurError,
} from '@spur/domain';
import type { AuditEntry } from './audit.ts';
import type { ConfigBundleRec, ConfigChangeRec, ConfigDiffRec } from './records.ts';

// The GraphQL side of config bundles (WP-522): storage key, audit entries, the mock preview and
// the canonical import diff. The archive format itself lives in `@spur/domain` (WP-536,
// SPEC-Q-571); its names are re-exported here for one release so no importer breaks.
// Import them from `@spur/domain`.
export {
  BUNDLE_FILES,
  BUNDLE_FORMAT_VERSION,
  BUNDLE_MAX_BYTES,
  BUNDLE_MAX_UNZIPPED_BYTES,
  type BundleArchiveMeta,
  type BundleArchiveWarnings,
  type BundleContent,
  type BundleEntityType,
  type BundleManifest,
  buildBundleArchive,
  canonicalJson,
  type ReadBundleResult,
  readBundleArchive,
} from '@spur/domain';

/** `t/<tenantId>/bundles/<bundleId>.zip` (section 7). */
export const bundleKey = (tenantId: string, bundleId: string) =>
  `t/${tenantId}/bundles/${bundleId}.zip`;

/** REQ-API-005: presigned download URLs live for 300 seconds. */
export const BUNDLE_DOWNLOAD_TTL_SECONDS = 300;

export const BUNDLE_CONTENT_TYPE = 'application/zip';

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const utf8 = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'));
const ENTITY_TYPES = Object.keys(BUNDLE_FILES) as BundleEntityType[];

/** The audit entry of an export (REQ-API-008): version and manifest, never the content. */
export function bundleExportedAudit(bundle: ConfigBundleRec): AuditEntry {
  return {
    action: 'exportConfig',
    entityType: 'config_bundle',
    entityId: bundle.id,
    after: { version: bundle.version, manifest: bundle.manifest },
  };
}

/** The audit entry of a presigned bundle download (REQ-SEC-008, WP-522). */
export function bundleDownloadAudit(bundle: ConfigBundleRec): AuditEntry {
  return {
    action: 'downloadConfigBundle',
    entityType: 'config_bundle',
    entityId: bundle.id,
    after: { version: bundle.version },
  };
}

/**
 * The mock world's import preview (`pnpm api:mock`): the same fixed change for every upload key.
 * The Postgres source reads and applies the real bundle.
 */
export function mockImportPreview(uploadKey: string): ConfigDiffRec {
  const changes: ConfigDiffRec['changes'] = [
    {
      entityType: 'partner',
      code: 'IMPORTED',
      action: 'create',
      before: null,
      after: { uploadKey },
    },
  ];
  const diffHash = createHash('sha256').update(JSON.stringify(changes)).digest('hex');
  return { diffHash, changes };
}

// Import side (WP-522 part 2): reading an uploaded archive and the canonical diff.

/** `ConfigChange.entityType` of each bundle entity type. */
export const CHANGE_ENTITY_TYPES: Record<BundleEntityType, string> = {
  partners: 'partner',
  partnerGroups: 'partnerGroup',
  envelopeProfiles: 'envelopeProfile',
  channels: 'channel',
  routes: 'route',
  rules: 'rule',
  grammars: 'grammar',
  mappings: 'mapping',
  codeLists: 'codeList',
};

/**
 * Entity types an `all` import may remove from the target, by deactivation (Q-076 point 2,
 * Q-074). The other types have no delete in v1, so the target keeps them.
 */
// SPEC-Q-217 (point 3): only active entities of these types, and only from an `all` bundle.
export const DEACTIVATABLE_TYPES: ReadonlySet<BundleEntityType> = new Set([
  'partners',
  'channels',
  'routes',
  'rules',
]);

type Entity = BundleContent[BundleEntityType][number];
type Version = { version: number } & Record<string, unknown>;

const versionsOf = (entity: Entity | undefined): Version[] =>
  Array.isArray(entity?.versions) ? (entity.versions as Version[]) : [];

/**
 * What the import compares and writes for one entity. Test cases are left out on both sides:
 * the bundle has their metadata but not their bytes (SPEC-Q-217). A mapping keeps the target's
 * published versions and gains the bundle's missing ones; published versions never change, so a
 * version number with other content in the target is refused.
 */
function importImage(
  type: BundleEntityType,
  entity: Entity,
  stored: Entity | undefined,
): Record<string, unknown> {
  if (type !== 'mappings') return entity;
  const { testCases: _testCases, ...rest } = entity;
  const merged = new Map(versionsOf(stored).map((v) => [v.version, v]));
  for (const v of versionsOf(entity)) {
    const have = merged.get(v.version);
    // SPEC-Q-217 (point 2): published versions are immutable; a differing one is refused.
    if (have !== undefined && canonicalJson(have) !== canonicalJson(v)) {
      throw new SpurError(
        'CONFIG_INVALID',
        `Mapping ${entity.code} version ${v.version} differs from the published version in this tenant`,
      );
    }
    merged.set(v.version, v);
  }
  return { ...rest, versions: [...merged.values()].sort((a, b) => a.version - b.version) };
}

const storedImage = (type: BundleEntityType, entity: Entity): Record<string, unknown> => {
  if (type !== 'mappings') return entity;
  const { testCases: _testCases, ...rest } = entity;
  return rest;
};

/**
 * The canonical diff of importing `bundle` into a tenant whose configuration is `target`
 * (Q-076 point 2): per entity type in file order and per code, a create, an update or (for an
 * `all` bundle, and only for active entities of DEACTIVATABLE_TYPES) a delete. Entities that are
 * equal are left out. A partner outside the bundle whose acknowledgement leg the bundle's route
 * drops is an update that clears the leg (WP-522c). Throws CONFIG_INVALID when a mapping version
 * conflicts.
 */
export function configDiff(
  bundle: BundleContent,
  target: BundleContent,
  scope: 'all' | 'selected',
): ConfigChangeRec[] {
  const changes: ConfigChangeRec[] = [];
  for (const type of ENTITY_TYPES) {
    const entityType = CHANGE_ENTITY_TYPES[type];
    const stored = new Map(target[type].map((e) => [e.code, e]));
    const incoming = new Map(bundle[type].map((e) => [e.code, e]));
    const codes = [...new Set([...stored.keys(), ...incoming.keys()])].sort(byText);
    for (const code of codes) {
      const have = stored.get(code);
      const want = incoming.get(code);
      if (want !== undefined) {
        const after = importImage(type, want, have);
        if (have === undefined) {
          changes.push({ entityType, code, action: 'create', before: null, after: after });
        } else {
          const before = storedImage(type, have);
          if (canonicalJson(before) !== canonicalJson(after)) {
            changes.push({
              entityType,
              code,
              action: 'update',
              before: before,
              after: after,
            });
          }
        }
      } else if (
        have !== undefined &&
        scope === 'all' &&
        DEACTIVATABLE_TYPES.has(type) &&
        have.active === true
      ) {
        // A deactivated partner that loses its leg has it cleared by the apply (SPEC-Q-430).
        // SPEC-Q-076: applied as deactivation (Q-074).
        changes.push({
          entityType,
          code,
          action: 'delete',
          before: storedImage(type, have),
          after: null,
        });
      } else if (have !== undefined && type === 'partners') {
        const cleared = withoutLostAckLeg(have, bundle.routes);
        if (cleared !== undefined) {
          changes.push({ entityType, code, action: 'update', before: have, after: cleared });
        }
      }
    }
  }
  return changes;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * WP-522c, Q-380 point 1: a target partner the bundle does not list, whose acknowledgement leg
 * (`outboundLeg: { route, seq }`) is on a route the bundle carries without an outbound leg of that
 * `seq`, loses the leg on import and falls back to the reply leg (REQ-ACK-002). Returns the
 * partner's image without the leg, which the diff lists as an update; otherwise undefined.
 */
function withoutLostAckLeg(
  partner: Entity,
  routes: BundleContent['routes'],
): Record<string, unknown> | undefined {
  const attributes = partner.attributes;
  if (!isRecord(attributes) || !isRecord(attributes.acknowledgement)) return undefined;
  const { outboundLeg, ...ack } = attributes.acknowledgement;
  if (!isRecord(outboundLeg)) return undefined;
  const route = routes.find((r) => r.code === outboundLeg.route);
  if (route === undefined) return undefined;
  const legs = Array.isArray(route.outbound) ? (route.outbound as unknown[]) : [];
  if (legs.some((l) => isRecord(l) && l.seq === outboundLeg.seq)) return undefined;
  return { ...partner, attributes: { ...attributes, acknowledgement: ack } };
}

/** Lower-case hex SHA-256 of the canonical JSON of the changes (`ConfigDiff.diffHash`). */
export const diffHashOf = (changes: readonly ConfigChangeRec[]): string =>
  sha256(utf8(canonicalJson(changes)));

/** The bundle entity type of a `ConfigChange.entityType`. */
export const bundleTypeOf = (entityType: string): BundleEntityType | undefined =>
  ENTITY_TYPES.find((t) => CHANGE_ENTITY_TYPES[t] === entityType);
