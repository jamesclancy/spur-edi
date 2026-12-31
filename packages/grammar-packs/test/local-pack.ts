// Q-1095: the UN/EDIFACT D.96A pack is not committed (the UNECE licence does not allow
// distributing it). Tests that need its real content use a pack generated on this machine, or
// generate one from the UNECE sources into a temporary folder; otherwise they are skipped.
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importPack, releaseConfig } from '@spur/edifact-importer';

/** A folder of hand-downloaded D.96A source files (as in the contract check). */
export const SOURCE_ENV = 'SPUR_EDIFACT_SOURCE_D96A';
/** A folder of generated packs, one subfolder per release (as apps/cli reads). */
export const PACKS_ENV = 'SPUR_EDIFACT_PACKS';
/** The importer's default output: git-ignored, never committed. */
export const OWN_PACK = fileURLToPath(new URL('../edifact/D96A/', import.meta.url));
/** The fetch script's download cache: git-ignored. */
export const SOURCE_CACHE = fileURLToPath(
  new URL('../../../tools/edifact-importer/.cache/D96A/', import.meta.url),
);

export type LocalPack =
  { dir: string; origin: string; temporary: boolean } | { dir: undefined; reason: string };

/** Generated D96A pack folders that hold a manifest, in lookup order. */
export function generatedPacks(env: NodeJS.ProcessEnv = process.env): string[] {
  const packs = env[PACKS_ENV];
  const roots = [OWN_PACK, ...(packs === undefined || packs === '' ? [] : [join(packs, 'D96A')])];
  return roots.filter((d) => existsSync(join(d, 'manifest.json')));
}

/** The source folder to read: SPUR_EDIFACT_SOURCE_D96A, else the fetch cache. */
export const sourceDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env[SOURCE_ENV] ?? SOURCE_CACHE;

/** Whether `dir` holds any of the release's required source files. */
export function hasSources(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const present = readdirSync(dir).map((n) => n.toUpperCase());
  return releaseConfig('D96A').required.some((n) => present.includes(n.toUpperCase()));
}

/**
 * A D96A pack to test: a generated one, else one generated now from the sources (a folder named
 * in SPUR_EDIFACT_SOURCE_D96A must hold them), else none, with the reason.
 */
export function d96aPack(env: NodeJS.ProcessEnv = process.env): LocalPack {
  const [generated] = generatedPacks(env);
  if (generated !== undefined)
    return { dir: generated, origin: `the generated pack in ${generated}`, temporary: false };
  const sources = sourceDir(env);
  if (env[SOURCE_ENV] !== undefined || hasSources(sources)) {
    const out = mkdtempSync(join(tmpdir(), 'spur-d96a-pack-'));
    importPack({ config: releaseConfig('D96A'), sourceDir: sources, outDir: out });
    return { dir: out, origin: `a pack generated from ${sources}`, temporary: true };
  }
  return {
    dir: undefined,
    reason:
      `no generated D96A pack (${OWN_PACK} or $${PACKS_ENV}/D96A) and no sources ` +
      `(${sources}); the pack is not committed (Q-1095), see tools/edifact-importer/README.md`,
  };
}

/** Removes a pack d96aPack generated into a temporary folder. */
export function releasePack(pack: LocalPack): void {
  if (pack.dir !== undefined && pack.temporary) rmSync(pack.dir, { recursive: true, force: true });
}
