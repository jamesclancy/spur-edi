import type { BundleEntities, BundleEntity, BundleMappingVersion } from '@spur/db';
import { SpurError } from '@spur/domain';
import { sourceDigest } from '@spur/graphql';
import { type CompileResult, SDK_VERSION, sourceHash } from '@spur/script-runtime';
import { compileMappingSource } from './mappings.ts';

// WP-538: an imported config bundle never brings in a mapping script of its own. Every mapping
// version and draft of the bundle is compiled from its `source` with the compiler and options of
// the publish path, and what the import compares, hashes and stores is that compile's output
// (REQ-SCR-001, REQ-SEC-003; closes Q-217 point 8).

/** Most mapping versions and drafts one bundle may cause to be compiled (Q-657). */
export const BUNDLE_MAX_COMPILES = 1_000;
/** Most bytes of mapping source, UTF-8, one bundle may cause to be compiled (Q-657). */
export const BUNDLE_MAX_SOURCE_BYTES = 64 * 1024 * 1024;

/** Compiles one mapping source; the shared helper of `saveMappingDraft` unless a test swaps it. */
export type MappingCompiler = (source: string) => Promise<CompileResult>;

type BundleMapping = BundleEntity & {
  versions: BundleMappingVersion[];
  draft?: BundleMappingVersion;
};

/**
 * Returns `entities` with every mapping version's and draft's `compiledJs`, `sourceMap`,
 * `sdkVersion` and `sourceHash` replaced by a fresh compile of its `source`. Throws
 * CONFIG_INVALID, before any compile, for a bundle over the Q-657 limits, and at the first
 * version or draft whose source does not compile (Q-656). Compiles run one at a time. A bundle
 * without mappings is returned as it is, compiling nothing.
 */
export async function recompileBundleMappings(
  entities: BundleEntities,
  compile: MappingCompiler = compileMappingSource,
): Promise<BundleEntities> {
  const mappings = entities.mappings as BundleMapping[];
  if (mappings.length === 0) return entities;
  checkCompileLimits(mappings);

  const out: BundleEntity[] = [];
  for (const m of mappings) {
    const versions: BundleMappingVersion[] = [];
    for (const v of m.versions) {
      versions.push(await recompiled(compile, v, `mappings ${m.code} version ${v.version}`));
    }
    const next: BundleMapping = { ...m, versions };
    if (m.draft !== undefined) {
      next.draft = await recompiled(
        compile,
        m.draft,
        `mappings ${m.code} draft version ${m.draft.version}`,
      );
    }
    out.push(next);
  }
  return { ...entities, mappings: out };
}

/**
 * The script of a version whose compile is still to come (WP-720, Q-750): the preview and the
 * synchronous part of `applyConfigImport` stand it in for `compiledJs` and `sourceMap`. It is
 * never stored: the asynchronous import replaces it by the real compile, or fails the run.
 */
export const PENDING_COMPILE = '';

/**
 * Returns `entities` with every mapping version and draft as a successful compile would leave
 * it, without compiling (WP-720, Q-750 point 2): `sdkVersion` and `sourceHash` are the values
 * the compile fills from the source, and `compiledJs` and `sourceMap` are PENDING_COMPILE. The
 * preview images and the diff hash of the result equal those of `recompileBundleMappings`
 * whenever every source compiles, because they never show the script or the map (Q-749, Q-897).
 * Throws CONFIG_INVALID for a bundle over the Q-657 limits, as the recompile does.
 */
// Q-897
export function withPendingCompile(entities: BundleEntities): BundleEntities {
  const mappings = entities.mappings as BundleMapping[];
  if (mappings.length === 0) return entities;
  checkCompileLimits(mappings);
  const pending = (v: BundleMappingVersion): BundleMappingVersion => ({
    ...v,
    compiledJs: PENDING_COMPILE,
    sourceMap: PENDING_COMPILE,
    sdkVersion: SDK_VERSION,
    sourceHash: sourceHash(v.source),
  });
  return {
    ...entities,
    mappings: mappings.map((m) => {
      const next: BundleMapping = { ...m, versions: m.versions.map(pending) };
      if (m.draft !== undefined) next.draft = pending(m.draft);
      return next;
    }),
  };
}

/** Q-657: the limits, checked before the first compile. */
function checkCompileLimits(mappings: readonly BundleMapping[]): void {
  let count = 0;
  let bytes = 0;
  for (const m of mappings) {
    for (const v of versionsOf(m)) {
      count += 1;
      bytes += Buffer.byteLength(v.source, 'utf8');
    }
  }
  if (count > BUNDLE_MAX_COMPILES) {
    throw new SpurError(
      'CONFIG_INVALID',
      `The bundle holds ${count} mapping versions and drafts; the limit is ${BUNDLE_MAX_COMPILES}`,
    );
  }
  if (bytes > BUNDLE_MAX_SOURCE_BYTES) {
    throw new SpurError(
      'CONFIG_INVALID',
      `The bundle holds ${bytes} bytes of mapping source; the limit is ${BUNDLE_MAX_SOURCE_BYTES} bytes`,
    );
  }
}

const versionsOf = (m: BundleMapping): BundleMappingVersion[] =>
  m.draft === undefined ? m.versions : [...m.versions, m.draft];

/**
 * One version with the fresh compile's fields. Q-655: the bundle's `compiledJs`, `sourceMap` and
 * `sdkVersion` are discarded whatever they hold, never compared, and a difference is not an
 * error. Q-656: a source that does not compile refuses the bundle, naming the version and the
 * first diagnostic's line and column but never its text, which may quote the source
 * (REQ-CON-008).
 */
async function recompiled(
  compile: MappingCompiler,
  v: BundleMappingVersion,
  owner: string,
): Promise<BundleMappingVersion> {
  const result = await compile(v.source);
  // Q-656
  if (!result.ok) {
    const first = result.diagnostics[0];
    const at = first === undefined ? '' : ` at line ${first.line} column ${first.column}`;
    throw new SpurError('CONFIG_INVALID', `${owner} does not compile${at}`, {
      details: first === undefined ? {} : { line: first.line, column: first.column },
    });
  }
  // Q-655. Q-921: no preview note for a bundle script that differs from this compile;
  // `ConfigDiff` has no warning field (WP-721 deliverable 3) and the preview does not compile.
  return {
    ...v,
    compiledJs: result.compiledJs,
    sourceMap: result.sourceMap,
    sdkVersion: result.sdkVersion,
    sourceHash: result.sourceHash,
  };
}

/** The fields a compile fills; the rest of a version is what its author wrote. */
const COMPILED_FIELDS = ['compiledJs', 'sourceMap', 'sdkVersion'] as const;

const authored = (v: BundleMappingVersion) =>
  JSON.stringify([v.version, v.source, v.sourceHash, v.notes]);

/**
 * Whether two mapping versions are the same version: equal number, source, source hash and notes.
 * Only the compiled fields, which another compiler release fills differently, may differ (Q-660).
 */
// SPEC-Q-660
export const sameAuthoredVersion = (a: BundleMappingVersion, b: BundleMappingVersion): boolean =>
  authored(a) === authored(b);

/**
 * Returns `bundle` with each mapping version the target already holds with the same source and
 * notes replaced by the target's stored version, so a version compiled by an older compiler
 * release in the target is neither refused as different nor listed as changed. The target keeps
 * that version as it is either way (Q-217 point 2); only the compiled fields may differ.
 */
// SPEC-Q-660
export function withStoredVersions(bundle: BundleEntities, target: BundleEntities): BundleEntities {
  const stored = new Map((target.mappings as BundleMapping[]).map((m) => [m.code, m]));
  let changed = false;
  const mappings = (bundle.mappings as BundleMapping[]).map((m) => {
    const have = stored.get(m.code);
    if (have === undefined) return m;
    const byNumber = new Map(have.versions.map((v) => [v.version, v]));
    let kept = false;
    const versions = m.versions.map((v) => {
      const t = byNumber.get(v.version);
      if (t === undefined || authored(t) !== authored(v)) return v;
      if (COMPILED_FIELDS.every((f) => t[f] === v[f])) return v;
      kept = true;
      return t;
    });
    if (!kept) return m;
    changed = true;
    return { ...m, versions };
  });
  return changed ? { ...bundle, mappings } : bundle;
}

/**
 * The audit and preview image of a mapping (Q-749): its versions without `source`, `compiledJs`
 * and `sourceMap`, which hold the mapping's code (REQ-CON-008, REQ-API-008). Each version carries
 * the source's `sourceSha256` and `sourceBytes` instead; the source hash, SDK version and whether
 * it is compiled stay, as in the `saveMappingDraft` audit. `previewConfigImport` lists mapping
 * changes through this image and the diff hash is computed over it.
 */
// Q-749
export function mappingAuditImage(
  image: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (image === null || !Array.isArray(image.versions)) return image;
  return {
    ...image,
    versions: (image.versions as BundleMappingVersion[]).map(
      ({ source, compiledJs, sourceMap: _m, ...v }) => ({
        ...v,
        ...sourceDigest(source),
        compiled: compiledJs !== null,
      }),
    ),
  };
}
