import { createHash } from 'node:crypto';
import { SpurError } from '@spur/domain';
import { unzipSync, type ZipOptions, zipSync } from 'fflate';
import { z } from 'zod';
import type { AuditEntry } from './audit.ts';
import type { ConfigBundleRec, ConfigChangeRec, ConfigDiffRec } from './records.ts';

// Config bundle archive (WP-522, Q-076 point 1): a zip with `manifest.json` and one canonical JSON
// file per entity type. Shared by every BundlesSource, so the mock and the Postgres sources
// build the same format.

export const BUNDLE_FORMAT_VERSION = 1;

/** The entity files of a bundle, by entity type, in archive order. */
export const BUNDLE_FILES = {
  partners: 'partners.json',
  partnerGroups: 'partner-groups.json',
  envelopeProfiles: 'envelope-profiles.json',
  channels: 'channels.json',
  routes: 'routes.json',
  rules: 'rules.json',
  grammars: 'grammars.json',
  mappings: 'mappings.json',
  codeLists: 'code-lists.json',
} as const;
export type BundleEntityType = keyof typeof BUNDLE_FILES;
const ENTITY_TYPES = Object.keys(BUNDLE_FILES) as BundleEntityType[];

/** Each entity type's records, each with a `code`, sorted by it. */
export type BundleContent = Record<
  BundleEntityType,
  readonly ({ code: string } & Record<string, unknown>)[]
>;

/** `t/<tenantId>/bundles/<bundleId>.zip` (section 7). */
export const bundleKey = (tenantId: string, bundleId: string) =>
  `t/${tenantId}/bundles/${bundleId}.zip`;

/** REQ-API-005: presigned download URLs live for 300 seconds. */
export const BUNDLE_DOWNLOAD_TTL_SECONDS = 300;

export const BUNDLE_CONTENT_TYPE = 'application/zip';

const manifestSchema = z.object({
  formatVersion: z.literal(BUNDLE_FORMAT_VERSION),
  bundleId: z.uuid(),
  sourceTenant: z.string(),
  sourceEnv: z.string(),
  exportedAt: z.iso.datetime(),
  /** `all` bundles may delete in the target on import; `selected` ones never do (Q-076). */
  scope: z.enum(['all', 'selected']),
  counts: z.record(z.string(), z.number().int().nonnegative()),
  /** Lower-case hex SHA-256 of each entity file. */
  files: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
  /**
   * WP-522c, Q-380 point 2: written only when not empty. `danglingAckLegs` are the sorted codes
   * of partners whose acknowledgement leg id named no leg at export, so the bundle carries them
   * without the leg. Bundles from before this field have no `warnings`.
   */
  warnings: z.object({ danglingAckLegs: z.array(z.string()) }).optional(),
});
export type BundleManifest = z.infer<typeof manifestSchema>;

export interface BundleArchiveMeta {
  bundleId: string;
  sourceTenant: string;
  sourceEnv: string;
  exportedAt: string;
  scope: 'all' | 'selected';
}

/** What the export found worth telling the importer (WP-522c, Q-380 point 2). */
export interface BundleArchiveWarnings {
  /** Codes of partners whose acknowledgement leg id named no leg; any order. */
  danglingAckLegs?: readonly string[];
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** JSON with object keys sorted at every level, two-space indent, final newline. */
export function canonicalJson(value: unknown): string {
  const sorted = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v !== null && typeof v === 'object') {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined)
          .sort(([a], [b]) => byText(a, b))
          .map(([k, x]) => [k, sorted(x)]),
      );
    }
    return v;
  };
  return `${JSON.stringify(sorted(value), null, 2)}\n`;
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const utf8 = (text: string) => new Uint8Array(Buffer.from(text, 'utf8'));

/**
 * Fixed entry time, built from local fields because zip stores local DOS time: every export has
 * the same entry headers, so equal content gives equal bytes.
 */
const ZIP_OPTIONS: ZipOptions = { level: 6, mtime: new Date(1980, 0, 1) };

/**
 * The bundle archive: entity files in BUNDLE_FILES order, then the manifest. Only the manifest's
 * bundle id and export time differ between two exports of the same configuration.
 */
export function buildBundleArchive(
  content: BundleContent,
  meta: BundleArchiveMeta,
  warnings: BundleArchiveWarnings = {},
): { bytes: Uint8Array; manifest: BundleManifest } {
  const entries: Record<string, [Uint8Array, ZipOptions]> = {};
  const counts: Record<string, number> = {};
  const files: Record<string, string> = {};
  for (const type of ENTITY_TYPES) {
    const bytes = utf8(canonicalJson(content[type]));
    entries[BUNDLE_FILES[type]] = [bytes, ZIP_OPTIONS];
    counts[type] = content[type].length;
    files[BUNDLE_FILES[type]] = sha256(bytes);
  }
  const manifest: BundleManifest = {
    formatVersion: BUNDLE_FORMAT_VERSION,
    ...meta,
    counts,
    files,
  };
  const dangling = [...new Set(warnings.danglingAckLegs ?? [])].sort(byText);
  if (dangling.length > 0) manifest.warnings = { danglingAckLegs: dangling };
  entries['manifest.json'] = [utf8(canonicalJson(manifest)), ZIP_OPTIONS];
  return { bytes: zipSync(entries, ZIP_OPTIONS), manifest };
}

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

/** Largest staged bundle accepted, compressed and in total uncompressed (SPEC-Q-217). */
export const BUNDLE_MAX_BYTES = 64 * 1024 * 1024;
export const BUNDLE_MAX_UNZIPPED_BYTES = 256 * 1024 * 1024;

const entityFileSchema = z.array(z.looseObject({ code: z.string().min(1) }));

export type ReadBundleResult =
  { ok: true; manifest: BundleManifest; content: BundleContent } | { ok: false; message: string };

/**
 * Reads and checks an uploaded bundle (Q-076 point 1): a zip holding exactly the manifest and
 * the entity files, format version 1, every file matching its manifest SHA-256 and count, and
 * codes unique per file. Entity fields are checked by the repository that applies them.
 */
export function readBundleArchive(bytes: Uint8Array): ReadBundleResult {
  const fail = (message: string): ReadBundleResult => ({ ok: false, message });
  if (bytes.byteLength > BUNDLE_MAX_BYTES) return fail('The bundle is too large');
  const expected = new Set<string>([...Object.values(BUNDLE_FILES), 'manifest.json']);
  let files: Record<string, Uint8Array>;
  try {
    let total = 0;
    let unexpected = false;
    files = unzipSync(bytes, {
      filter: (file) => {
        total += file.originalSize;
        if (!expected.has(file.name)) unexpected = true;
        return expected.has(file.name) && total <= BUNDLE_MAX_UNZIPPED_BYTES;
      },
    });
    if (unexpected) return fail('The bundle holds files that are not part of the format');
    if (total > BUNDLE_MAX_UNZIPPED_BYTES) return fail('The bundle is too large');
  } catch {
    return fail('The upload is not a zip archive');
  }
  const json = (name: string): unknown => {
    const file = files[name];
    if (file === undefined) throw new Error(`missing ${name}`);
    return JSON.parse(Buffer.from(file).toString('utf8'));
  };
  let manifestValue: unknown;
  try {
    manifestValue = json('manifest.json');
  } catch {
    return fail('The bundle has no readable manifest.json');
  }
  const manifest = manifestSchema.safeParse(manifestValue);
  if (!manifest.success) {
    const version = (manifestValue as { formatVersion?: unknown } | null)?.formatVersion;
    return fail(
      version !== BUNDLE_FORMAT_VERSION
        ? `Unsupported bundle format version; expected ${BUNDLE_FORMAT_VERSION}`
        : 'The bundle manifest is invalid',
    );
  }
  const content = {} as Record<BundleEntityType, BundleContent[BundleEntityType]>;
  for (const type of ENTITY_TYPES) {
    const name = BUNDLE_FILES[type];
    const file = files[name];
    if (file === undefined) return fail(`The bundle has no ${name}`);
    if (manifest.data.files[name] !== sha256(file)) {
      return fail(`${name} does not match its manifest checksum`);
    }
    let parsed: z.infer<typeof entityFileSchema>;
    try {
      parsed = entityFileSchema.parse(json(name));
    } catch {
      return fail(`${name} is not a list of entities with codes`);
    }
    if (manifest.data.counts[type] !== parsed.length) {
      return fail(`${name} does not match its manifest count`);
    }
    // SPEC-Q-217 (point 7): a bundle that repeats a code is refused.
    if (new Set(parsed.map((e) => e.code)).size !== parsed.length) {
      return fail(`${name} repeats an entity code`);
    }
    content[type] = parsed;
  }
  return { ok: true, manifest: manifest.data, content };
}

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
