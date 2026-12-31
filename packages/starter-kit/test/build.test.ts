import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseBundleEntities } from '@spur/db';
import { findSecretKeys, readBundleArchive, SPUR_ID_NAMESPACE } from '@spur/domain';
import { v5 as uuidv5 } from 'uuid';
import { describe, expect, it } from 'vitest';
import {
  buildStarterKit,
  DEFAULT_FOLDER_ROOT,
  KIT_BUNDLE_ID,
  KIT_EXPORTED_AT,
  kitContent,
} from '../src/index.ts';

// WP-909 AC4 (deterministic build that `readBundleArchive` accepts) and AC6 (no EDIFACT content,
// no ASC X12 transaction set but the invented sample, no secret, no real host: ADR-012, Q-1095,
// Q-1125, REQ-SEC-003). Names of real companies are a reviewer check; the scan pins the kit's own.

const PACKAGE = fileURLToPath(new URL('../', import.meta.url));

/** Every file of the kit sources, sample inputs and expected outputs, by package path. */
function kitFiles(): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.set(relative(PACKAGE, path), readFileSync(path, 'utf8'));
    }
  };
  for (const dir of ['kit', 'samples', 'expected']) walk(join(PACKAGE, dir));
  return files;
}

describe('WP-909 AC4 the kit bundle build', () => {
  it('WP-909 AC4 two builds give byte-identical archives', () => {
    const first = buildStarterKit();
    const second = buildStarterKit();
    expect(Buffer.from(second.bytes).equals(Buffer.from(first.bytes))).toBe(true);
  });

  it('WP-909 AC4 the archive passes readBundleArchive with scope selected and the fixed id and time', () => {
    const read = readBundleArchive(buildStarterKit().bytes);
    if (!read.ok) throw new Error(read.message);
    expect(KIT_BUNDLE_ID).toBe(uuidv5('spur-starter-kit@1', SPUR_ID_NAMESPACE));
    expect(read.manifest).toMatchObject({
      bundleId: KIT_BUNDLE_ID,
      exportedAt: KIT_EXPORTED_AT,
      scope: 'selected',
      counts: {
        partners: 3,
        partnerGroups: 1,
        envelopeProfiles: 1,
        channels: 12,
        routes: 6,
        rules: 6,
        grammars: 5,
        mappings: 6,
        codeLists: 1,
      },
    });
    expect(read.manifest.warnings).toBeUndefined();
  });

  it('WP-909 AC4 every entity passes the strict bundle import schemas', () => {
    const read = readBundleArchive(buildStarterKit().bytes);
    if (!read.ok) throw new Error(read.message);
    expect(() => parseBundleEntities(read.content)).not.toThrow();
  });

  it('WP-909 AC4 codes the kit chooses start with KIT-; derived codes name kit entities', () => {
    const content = kitContent();
    for (const type of ['partners', 'partnerGroups', 'channels', 'routes'] as const) {
      for (const e of content[type]) expect(e.code, type).toMatch(/^KIT-/);
    }
    for (const type of ['mappings', 'codeLists'] as const) {
      for (const e of content[type]) expect(e.code, type).toMatch(/^KIT-/);
    }
    expect(content.grammars.map((g) => g.code)).toEqual([
      'csv/kit_order_v1/1',
      'fixed/kit_order_v1/1',
      'json/kit_order_v1/1',
      'x12/ZZ_DEMO_ORDER/1',
      'xml/kit_order_v1/1',
    ]);
  });

  it('WP-909 AC2 a folder root moves every localdir channel and nothing else', () => {
    const moved = kitContent({ folderRoot: '/srv/kit' });
    const folders = moved.channels.map((c) => (c.settings as { folder: string }).folder);
    expect(folders.every((f) => f.startsWith('/srv/kit/'))).toBe(true);
    const shipped = kitContent().channels.map((c) => (c.settings as { folder: string }).folder);
    expect(shipped.every((f) => f.startsWith(`${DEFAULT_FOLDER_ROOT}/`))).toBe(true);
    expect({ ...moved, channels: [] }).toEqual({ ...kitContent(), channels: [] });
  });
});

describe('WP-909 AC6 ADR-012 Q-1095 Q-1125 REQ-SEC-003 the kit holds no forbidden content', () => {
  const content = kitContent();
  const files = kitFiles();

  it('WP-909 AC6 REQ-SEC-003 no secret-named key and no secret reference anywhere in the kit', () => {
    expect(findSecretKeys(content)).toEqual([]);
    for (const [path, text] of files) {
      if (path.endsWith('.json')) expect(findSecretKeys(JSON.parse(text)), path).toEqual([]);
      expect(text, path).not.toMatch(/secretRef|arn:aws|password|changeme|\*{3}/i);
    }
  });

  it('WP-909 AC6 the kit has no partner-less envelope profile, so it never changes a tenant default', () => {
    expect(content.envelopeProfiles.map((p) => [p.code, p.partner])).toEqual([
      ['KIT-SOUTH/x12', 'KIT-SOUTH'],
    ]);
  });

  it('WP-909 Q-1181 the X12 profile names GS01 for the invented set ZZ1', () => {
    const south = content.envelopeProfiles[0] ?? { settings: {} };
    expect((south.settings as { functionalIds?: unknown }).functionalIds).toEqual({ ZZ1: 'ZZ' });
  });

  it('WP-909 AC6 channels are localdir only, so none needs a secret to run', () => {
    expect(new Set(content.channels.map((c) => c.type))).toEqual(new Set(['localdir']));
  });

  it('WP-909 AC6 no host name, URL or address in any kit file', () => {
    const host = /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|co|uk|de|nl|eu|local|internal|example)\b/i;
    for (const [path, text] of files) {
      expect(text, path).not.toMatch(/\b(?:https?|s?ftp|ftps):\/\//i);
      expect(text, path).not.toMatch(host);
      expect(text, path).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);
    }
  });

  it('WP-909 AC6 Q-1125 Q-1095 no EDIFACT grammar, code list, code value or message', () => {
    expect(content.grammars.filter((g) => g.editype === 'edifact')).toEqual([]);
    for (const list of content.codeLists) expect(list.code).not.toMatch(/edifact|unece|^\d{4}$/i);
    for (const [path, text] of files) {
      expect(text, path).not.toMatch(/\bUN[ABHTZ]\+|UNOC|D96A|ORDERS_D|edifact/i);
    }
  });

  it('WP-909 AC6 ADR-012 the only X12 transaction set is the invented ZZ_DEMO_ORDER (ST01 ZZ1)', () => {
    const x12 = content.grammars.filter((g) => g.editype === 'x12');
    expect(x12.map((g) => g.messageType)).toEqual(['ZZ_DEMO_ORDER']);
    for (const [path, text] of files) {
      for (const [, set] of text.matchAll(/\bST\*([^*~]+)\*/g)) expect(set, path).toBe('ZZ1');
    }
    for (const rule of content.rules) {
      if (rule.fromEditype === 'x12') expect(rule.fromMessageType).toBe('ZZ_DEMO_ORDER');
    }
  });

  it('WP-909 AC6 partner names are the kit’s own invented names', () => {
    expect(content.partners.map((p) => p.name)).toEqual([
      'Kit Home (self)',
      'Kit North Buyer',
      'Kit South Buyer',
    ]);
  });
});
