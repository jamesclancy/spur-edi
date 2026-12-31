import { regenerateAndCompare, releaseConfig, verifyPack } from '@spur/edifact-importer';
import { describe, expect, it } from 'vitest';
import { generatedPacks, hasSources, sourceDir } from '../local-pack.ts';

// WP-826 AC2 (REQ-GRM-021, Q-1095): the D.01B pack is never committed. A locally generated one
// is checked against its own manifest and, where the sources are present (the fetch cache, or
// SPUR_EDIFACT_SOURCE_D01B naming a folder of hand-downloaded files), against a byte-for-byte
// regeneration. With no local pack the check is skipped and says so.
const SOURCES = sourceDir(process.env, 'D01B');

describe('D01B pack contract (WP-826, Q-1095)', () => {
  it('WP-826 AC2 Q-1095 a locally generated D01B pack matches its manifest and the sources', () => {
    const packs = generatedPacks(process.env, 'D01B');
    if (packs.length === 0) console.info('D01B local pack check skipped: no generated pack');
    else if (!hasSources(SOURCES, 'D01B'))
      console.info(`D01B regeneration skipped: no sources at ${SOURCES}`);
    for (const pack of packs) {
      expect(verifyPack(pack), pack).toEqual([]);
      if (!hasSources(SOURCES, 'D01B')) continue;
      expect(regenerateAndCompare(pack, SOURCES, releaseConfig('D01B')), pack).toEqual({
        status: 'compared',
        differences: [],
      });
    }
  });
});
