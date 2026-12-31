// Q-1095: no UN/EDIFACT directory pack is committed (the UNECE licence does not allow
// distributing one). Tests that need a release's real content use a pack generated on this
// machine, or generate one from the UNECE sources into a temporary folder; otherwise they are
// skipped and say why.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importPack, releaseConfig } from '@spur/edifact-importer';
import { EDIFACT_PACKS_ENV, OWN_PACKS_ROOT, PACK_MANIFEST } from '../src/index.ts';

/** The variable naming a folder of hand-downloaded source files of a release. */
export const sourceEnv = (release: string): string => `SPUR_EDIFACT_SOURCE_${release}`;
/** A folder of hand-downloaded D.96A source files (as in the contract check). */
export const SOURCE_ENV = sourceEnv('D96A');
/** A folder of generated packs, one subfolder per release (as apps/cli reads). */
export const PACKS_ENV = EDIFACT_PACKS_ENV;
/** The importer's default output for a release: git-ignored, never committed. */
export const ownPack = (release: string): string => join(OWN_PACKS_ROOT, release);
export const OWN_PACK = ownPack('D96A');
/** The fetch script's download cache for a release: git-ignored. */
export const sourceCache = (release: string): string =>
  fileURLToPath(new URL(`../../../tools/edifact-importer/.cache/${release}/`, import.meta.url));
export const SOURCE_CACHE = sourceCache('D96A');

export type LocalPack =
  { dir: string; origin: string; temporary: boolean } | { dir: undefined; reason: string };

/** Generated pack folders of a release that hold a manifest, in lookup order. */
export function generatedPacks(env: NodeJS.ProcessEnv = process.env, release = 'D96A'): string[] {
  const packs = env[PACKS_ENV];
  const roots = [
    ownPack(release),
    ...(packs === undefined || packs === '' ? [] : [join(packs, release)]),
  ];
  return roots.filter((d) => existsSync(join(d, PACK_MANIFEST)));
}

/** The source folder to read: SPUR_EDIFACT_SOURCE_<release>, else the fetch cache. */
export const sourceDir = (env: NodeJS.ProcessEnv = process.env, release = 'D96A'): string =>
  env[sourceEnv(release)] ?? sourceCache(release);

/** Whether `dir` holds any of the release's required source files. */
export function hasSources(dir: string, release = 'D96A'): boolean {
  if (!existsSync(dir)) return false;
  const present = readdirSync(dir).map((n) => n.toUpperCase());
  return releaseConfig(release).required.some((n) => present.includes(n.toUpperCase()));
}

/**
 * A pack of `release` to test: a generated one, else one generated now from the sources (a
 * folder named in SPUR_EDIFACT_SOURCE_<release> must hold them), else none, with the reason.
 */
export function localPack(release: string, env: NodeJS.ProcessEnv = process.env): LocalPack {
  const [generated] = generatedPacks(env, release);
  if (generated !== undefined)
    return { dir: generated, origin: `the generated pack in ${generated}`, temporary: false };
  const sources = sourceDir(env, release);
  if (env[sourceEnv(release)] !== undefined || hasSources(sources, release)) {
    const out = mkdtempSync(join(tmpdir(), `spur-${release.toLowerCase()}-pack-`));
    importPack({ config: releaseConfig(release), sourceDir: sources, outDir: out });
    return { dir: out, origin: `a pack generated from ${sources}`, temporary: true };
  }
  return {
    dir: undefined,
    reason:
      `no generated ${release} pack (${ownPack(release)} or $${PACKS_ENV}/${release}) and no ` +
      `sources (${sources}); the pack is not committed (Q-1095), see ` +
      'tools/edifact-importer/README.md',
  };
}

/** The D96A pack to test (see localPack). */
export const d96aPack = (env: NodeJS.ProcessEnv = process.env): LocalPack => localPack('D96A', env);

/** Deletes a pack that localPack generated into a temporary folder. */
export function releasePack(pack: LocalPack): void {
  if (pack.dir !== undefined && pack.temporary) rmSync(pack.dir, { recursive: true, force: true });
}
