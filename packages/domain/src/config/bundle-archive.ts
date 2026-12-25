import { strFromU8, strToU8, unzipSync, type ZipOptions, zipSync } from 'fflate';
import { z } from 'zod';
import { sha256OfBytes } from './sha256.ts';

// Config bundle archive (WP-522, Q-076 point 1): a zip with `manifest.json` and one canonical JSON
// file per entity type. Shared by every bundle source, so the mock and the Postgres sources build
// the same format, and the holdout runner reads it without the GraphQL package.
// SPEC-Q-571: moved here from `@spur/graphql` by WP-536, unchanged in behaviour. The import diff,
// the audit entries and the mock preview stay in `@spur/graphql`.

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

/** The `manifest.json` of a bundle archive. */
export const bundleManifestSchema = z.object({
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
export type BundleManifest = z.infer<typeof bundleManifestSchema>;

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

/**
 * UTF-8 text of a file. A leading byte order mark is kept, as a Node `Buffer` decode keeps it,
 * so a file starting with one is not JSON, as before the move.
 */
const textOf = (bytes: Uint8Array): string => {
  const text = strFromU8(bytes);
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return bom && !text.startsWith('\uFEFF') ? `\uFEFF${text}` : text;
};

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
    const bytes = strToU8(canonicalJson(content[type]));
    entries[BUNDLE_FILES[type]] = [bytes, ZIP_OPTIONS];
    counts[type] = content[type].length;
    files[BUNDLE_FILES[type]] = sha256OfBytes(bytes);
  }
  const manifest: BundleManifest = {
    formatVersion: BUNDLE_FORMAT_VERSION,
    ...meta,
    counts,
    files,
  };
  const dangling = [...new Set(warnings.danglingAckLegs ?? [])].sort(byText);
  if (dangling.length > 0) manifest.warnings = { danglingAckLegs: dangling };
  entries['manifest.json'] = [strToU8(canonicalJson(manifest)), ZIP_OPTIONS];
  return { bytes: zipSync(entries, ZIP_OPTIONS), manifest };
}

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
    return JSON.parse(textOf(file));
  };
  let manifestValue: unknown;
  try {
    manifestValue = json('manifest.json');
  } catch {
    return fail('The bundle has no readable manifest.json');
  }
  const manifest = bundleManifestSchema.safeParse(manifestValue);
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
    if (manifest.data.files[name] !== sha256OfBytes(file)) {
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
