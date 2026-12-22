import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { regenerateAndCompare, releaseConfig, verifyPack } from '@spur/edifact-importer';
import { describe, expect, it } from 'vitest';

// WP-111 deliverable: the committed D96A pack always matches its manifest; where the UNECE
// sources are present (the fetch script's cache, or SPUR_EDIFACT_SOURCE_D96A pointing at a
// folder of hand-downloaded files) the pack is regenerated and compared byte for byte (Q-031).
const PACK = fileURLToPath(new URL('../../edifact/D96A/', import.meta.url));
const CACHE = fileURLToPath(
  new URL('../../../../tools/edifact-importer/.cache/D96A/', import.meta.url),
);
const EXPLICIT = process.env.SPUR_EDIFACT_SOURCE_D96A;
const SOURCES = EXPLICIT ?? CACHE;

describe('D96A pack contract (WP-111, Q-031)', () => {
  it('WP-111 AC4 AC5 REQ-GRM-011 every committed file matches the manifest checksums', () => {
    expect(existsSync(PACK)).toBe(true);
    expect(verifyPack(PACK)).toEqual([]);
  });

  it('WP-111 AC4 REQ-GRM-011 regenerating from the cached sources gives byte-identical files', () => {
    const result = regenerateAndCompare(PACK, SOURCES, releaseConfig('D96A'), {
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
