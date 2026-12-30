import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { regenerateAndCompare, releaseConfig, verifyPack } from '@spur/edifact-importer';
import { describe, expect, it } from 'vitest';
import { generatedPacks, hasSources, sourceDir } from '../local-pack.ts';

// WP-111 contract check, reworked for Q-1095: the D.96A pack is no longer committed, so there
// are no committed files to verify. Always: no pack is committed and a generated one would be
// git-ignored. The importer's own test:contract runs the pack checks on invented fixtures and,
// where the UNECE sources are present, checks a regeneration against the release's recorded
// manifest checksum. Here a locally generated pack is checked against its own manifest and,
// where the sources are present (the fetch script's cache, or SPUR_EDIFACT_SOURCE_D96A), against
// a byte-for-byte regeneration.
const SOURCES = sourceDir();
const ROOT = join(import.meta.dirname, '../../../..');
const git = (...args: string[]): string =>
  execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });

describe('D96A pack contract (WP-111, Q-031, Q-1095)', () => {
  it('Q-1095 no directory pack is committed and a generated one is git-ignored', () => {
    const tracked = git('ls-files', 'packages/grammar-packs/edifact').split('\n');
    expect(tracked.filter((p) => /\/edifact\/D\d\d[A-Z]\//.test(p))).toEqual([]);
    for (const path of [
      'packages/grammar-packs/edifact/D96A/manifest.json',
      'packages/grammar-packs/edifact/D01B/codes/edifact_1001.json',
    ]) {
      expect(git('check-ignore', '--no-index', path).trim()).toBe(path);
    }
  });

  it('WP-111 AC4 Q-1095 a locally generated pack matches its manifest and the sources', () => {
    const packs = generatedPacks();
    if (packs.length === 0) console.info('D96A local pack check skipped: no generated pack');
    for (const pack of packs) {
      expect(verifyPack(pack), pack).toEqual([]);
      if (!hasSources(SOURCES)) continue;
      expect(regenerateAndCompare(pack, SOURCES, releaseConfig('D96A')), pack).toEqual({
        status: 'compared',
        differences: [],
      });
    }
  });
});
