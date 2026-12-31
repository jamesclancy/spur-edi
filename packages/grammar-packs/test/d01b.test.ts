import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadGrammar, validateGrammarSchema } from '@spur/grammar';
import { afterAll, describe, expect, it } from 'vitest';
import { directoryPackSource } from '../src/index.ts';
import { localPack, releasePack } from './local-pack.ts';

// WP-826: the UN/EDIFACT D.01B pack (Q-969). Q-1095: the pack is not committed and this file
// quotes no directory text. These tests run on a locally generated pack or sources
// (SPUR_EDIFACT_SOURCE_D01B); otherwise they are skipped, and say why.
const pack = localPack('D01B');
afterAll(() => releasePack(pack));
if (pack.dir === undefined) console.info(`D01B pack tests skipped: ${pack.reason}`);
else console.info(`D01B pack tests run on ${pack.origin}`);

describe.skipIf(pack.dir === undefined)('D01B pack, every message', () => {
  it('WP-826 AC1 REQ-GRM-021 REQ-GRM-016 every message of the local D01B pack validates and loads', () => {
    const dir = pack.dir as string;
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as {
      release: string;
      messages: string[];
    };
    expect(manifest.release).toBe('D01B');
    expect(manifest.messages.length).toBeGreaterThan(0);
    // A pack generated into a temporary folder is not named D01B, so it cannot be looked up.
    const named = basename(dir) === 'D01B';
    const source = directoryPackSource({ roots: [dirname(dir)] });
    for (const type of manifest.messages) {
      const doc = validateGrammarSchema(
        JSON.parse(readFileSync(join(dir, `${type}.json`), 'utf8')),
      );
      expect(doc.messageType, type).toBe(type);
      expect(doc.title, type).toBeTruthy();
      if (named) expect(loadGrammar(`edifact/${type}`, source).compiled).toBeDefined();
    }
  });
});
