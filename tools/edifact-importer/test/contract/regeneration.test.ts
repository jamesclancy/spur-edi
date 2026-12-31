import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  buildPack,
  importPack,
  MANIFEST,
  readSourceFiles,
  regenerateAndCompare,
  regenerateAndFingerprint,
  releaseConfig,
  sha256,
  verifyPack,
} from '../../src/index.ts';
import { config, fixtureConfig, tempDir, writeFixtureSources } from '../helpers.ts';

// `test:contract` (WP-111, Q-031; Q-1095): no generated pack is committed any more. Always: the
// pack checks run end to end on the invented fixture directory (no UNECE text). Where the UNECE
// D.96A sources are present (the fetch cache, or SPUR_EDIFACT_SOURCE_D96A naming a folder of
// hand-downloaded files), the pack is regenerated in memory and its manifest must match the
// checksum recorded for the release, which proves byte-identical output.
const CACHE = fileURLToPath(new URL('../../.cache/D96A/', import.meta.url));
const EXPLICIT = process.env.SPUR_EDIFACT_SOURCE_D96A;
const SOURCES = EXPLICIT ?? CACHE;

describe('EDIFACT importer contract (WP-111, Q-1095)', () => {
  it('WP-111 AC4 AC5 Q-1095 the pack checks pass on a pack generated from invented fixtures', () => {
    const sources = writeFixtureSources();
    const out = tempDir('contract');
    importPack({ config, sourceDir: sources, outDir: out });
    expect(existsSync(join(out, MANIFEST))).toBe(true);
    expect(verifyPack(out)).toEqual([]);
    expect(regenerateAndCompare(out, sources, config)).toEqual({
      status: 'compared',
      differences: [],
    });
    const manifest = buildPack(readSourceFiles(sources, config), config).get(MANIFEST) as string;
    const fingerprint = sha256(Buffer.from(manifest, 'utf8'));
    expect(regenerateAndFingerprint(sources, { ...config, manifestSha256: fingerprint })).toEqual({
      status: 'compared',
      differences: [],
    });
  });

  it('WP-826 AC2 Q-1095 the pack checks pass on a pack generated from the invented D.01B fixtures', () => {
    const d01b = fixtureConfig('D01B');
    const sources = writeFixtureSources(undefined, 'D01B');
    const out = tempDir('contract-d01b');
    importPack({ config: d01b, sourceDir: sources, outDir: out });
    expect(verifyPack(out)).toEqual([]);
    expect(regenerateAndCompare(out, sources, d01b)).toEqual({
      status: 'compared',
      differences: [],
    });
  });

  it('WP-111 AC4 REQ-GRM-011 regenerating from the D.96A sources matches the release checksum', () => {
    const result = regenerateAndFingerprint(SOURCES, releaseConfig('D96A'), {
      // Only the default cache may be absent; a folder named in the variable must hold the files.
      requireSources: EXPLICIT !== undefined,
    });
    if (result.status === 'skipped') {
      console.info(`D96A regeneration skipped: ${result.reason}`);
      return;
    }
    console.info(`D96A regeneration compared against ${SOURCES}`);
    expect(result.differences).toEqual([]);
  });
});
