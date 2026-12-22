import { createHash } from 'node:crypto';
import { type ZipOptions, zipSync } from 'fflate';
import { z } from 'zod';
import type { AuditEntry } from './audit.ts';
import type { ConfigBundleRec, ConfigDiffRec } from './records.ts';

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
});
export type BundleManifest = z.infer<typeof manifestSchema>;

export interface BundleArchiveMeta {
  bundleId: string;
  sourceTenant: string;
  sourceEnv: string;
  exportedAt: string;
  scope: 'all' | 'selected';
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
 * The real sources reject import until WP-522 part 2 lands.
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
