import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SpurError } from '@spur/domain';
import { grammarSource, loadGrammar, validateGrammarSchema } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  buildPack,
  importPack,
  MANIFEST,
  MAX_ARCHIVE_DEPTH,
  manifestSchema,
  readSourceFiles,
  sha256,
} from '../src/index.ts';
import {
  buildZip,
  encodeCp437,
  fixtureSourceBytes,
  fixtureText,
  tempDir,
  writeFixtureSources,
} from './helpers.ts';

// WP-920: the importer reads a folder or a release zip through discovery, with no release
// argument and no release table. Invented directory texts only (Q-1095).

const zipOf = (files: ReadonlyMap<string, Uint8Array>, folder = ''): Uint8Array =>
  buildZip([...files].map(([name, data]) => ({ name: `${folder}${name}`, data })));

const writeFolder = (files: Record<string, Uint8Array>): string => {
  const dir = tempDir('wp920');
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(dir, name), bytes);
  return dir;
};

const caught = (run: () => unknown): SpurError => {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(SpurError);
    return error as SpurError;
  }
  throw new Error('expected a refusal');
};

const manifestOf = (out: string) =>
  manifestSchema.parse(JSON.parse(readFileSync(join(out, MANIFEST), 'utf8')));

const d01b = fixtureSourceBytes(undefined, 'D01B');
const SERVICE = new Set(['PART4_D.ZIP', 'UNSL.ZIP']);
/** The D.01B download as one zip (in a `d01b/` folder), without the D.96A service files. */
const d01bZip = zipOf(new Map([...d01b].filter(([n]) => !SERVICE.has(n))), 'd01b/');

describe('WP-920 AC1 the importer reads both naming styles and an unknown release', () => {
  it('WP-920 AC1 REQ-GRM-011 the TR.. fixture folder imports with no release argument', () => {
    const out = tempDir('tr');
    const result = importPack({ sourceDir: writeFixtureSources(), outDir: out });
    expect(result.release.id).toBe('D96A');
    expect(manifestOf(out).messages).toEqual(['ZZMINI_D96A', 'ZZTEST_D96A']);
  });

  it('WP-920 AC1 AC4 the ED.. download zip with the service files added next to it imports', () => {
    const sourceDir = writeFolder({
      'd01b.zip': d01bZip,
      'PART4_D.ZIP': d01b.get('PART4_D.ZIP') as Uint8Array,
      'UNSL.ZIP': d01b.get('UNSL.ZIP') as Uint8Array,
    });
    const named: string[] = [];
    const out = tempDir('ed');
    const result = importPack({
      sourceDir,
      outDir: (release) => {
        named.push(release.id);
        return out;
      },
    });
    expect(named).toEqual(['D01B']);
    const manifest = manifestOf(out);
    expect(manifest.messages).toEqual(['ZZORDR_D01B']);
    expect(manifest.source.files.map((f) => [f.name, f.required])).toEqual([
      ['PART4_D.ZIP', true],
      ['UNSL.ZIP', true],
      ['d01b.zip', true],
    ]);
    // Q-1144: the manifest records which members and sources supplied the service segments.
    expect(manifest.source.serviceSegments).toBe(
      'UNH, UNT and UNS from D422_D.96A (PART4_D.ZIP); service codes from UNSL.96A (UNSL.ZIP)',
    );
    expect(result.release.label).toBe('UN/EDIFACT D.01B directory');
    // The grammars and code lists are those of the plain D.01B folder, byte for byte.
    const plain = buildPack(readSourceFiles(writeFixtureSources(undefined, 'D01B')));
    for (const [path, text] of plain) {
      if (path !== MANIFEST) expect(readFileSync(join(out, path), 'utf8'), path).toBe(text);
    }
  });

  it('WP-920 AC1 Q-1144 a release zip named directly gives the same manifest as its folder', () => {
    const files = fixtureSourceBytes();
    const zip = writeFolder({ 'd96a.zip': zipOf(files, 'd96a/') });
    const fromZip = buildPack(readSourceFiles(join(zip, 'd96a.zip')));
    const fromFolder = buildPack(readSourceFiles(writeFixtureSources()));
    expect(fromZip.get(MANIFEST)).toBe(fromFolder.get(MANIFEST));
  });

  it('WP-920 AC1 REQ-GRM-011 REQ-GRM-021 an invented release D.99Z imports and its grammars load', () => {
    const rename: Record<string, [string, string]> = {
      'TRSD.96A': ['EDSD.ZIP', 'EDSD.99Z'],
      'TRCD.96A': ['EDCD.ZIP', 'EDCD.99Z'],
      'TRED.96A': ['EDED.ZIP', 'EDED.99Z'],
      'UNCL-1.96A': ['UNCL.ZIP', 'UNCL-1.99Z'],
      'UNSL.96A': ['UNSL.ZIP', 'UNSL.99Z'],
      'D422_D.96A': ['PART4.ZIP', 'D422_D.99Z'],
      'ZZMINI_D.96A': ['EDMD.ZIP', 'ZZMINI_D.99Z'],
      'ZZTEST_D.96A': ['EDMD.ZIP', 'ZZTEST_D.99Z'],
    };
    const archives = new Map<string, { name: string; data: Uint8Array }[]>();
    for (const [member, [archive, name]] of Object.entries(rename)) {
      const text = fixtureText(member).replace('Release      : 96A', 'Release      : 99Z');
      archives.set(archive, [...(archives.get(archive) ?? []), { name, data: encodeCp437(text) }]);
    }
    const sourceDir = writeFolder(
      Object.fromEntries([...archives].map(([name, entries]) => [name, buildZip(entries)])),
    );
    const out = tempDir('d99z');
    const result = importPack({ sourceDir, outDir: out });
    const manifest = manifestOf(out);
    expect(manifest.release).toBe('D99Z');
    expect(manifest.source).toMatchObject({
      label: 'UN/EDIFACT D.99Z directory',
      page: 'https://service.unece.org/trade/untdid/d99z/',
      downloads: [],
      serviceSegments:
        'UNH, UNT and UNS from D422_D.99Z (PART4.ZIP); service codes from UNSL.99Z (UNSL.ZIP)',
    });
    // No published checksums for a release no table knows: every file is unknown.
    expect(new Set(result.checksums?.map((c) => c.status))).toEqual(new Set(['unknown']));
    expect(manifest.messages).toEqual(['ZZMINI_D99Z', 'ZZTEST_D99Z']);
    const docs = manifest.messages.map((type) =>
      validateGrammarSchema(JSON.parse(readFileSync(join(out, `${type}.json`), 'utf8'))),
    );
    for (const doc of docs)
      expect(loadGrammar(`edifact/${doc.messageType}`, grammarSource(docs)).compiled).toBeDefined();
  });
});

describe('WP-920 AC4 AC6 refusals and ignored members through the importer', () => {
  it('WP-920 AC4 an ED.. download without the service files refuses and names their archives', () => {
    const error = caught(() =>
      importPack({ sourceDir: writeFolder({ 'd01b.zip': d01bZip }), outDir: tempDir('no') }),
    );
    expect(error.code).toBe('NOT_FOUND');
    expect(error.details).toMatchObject({ roles: ['syntaxRules', 'serviceCodes'] });
    expect(error.message).toContain('PART4_D.ZIP or PART4.ZIP');
    expect(error.message).toContain("D.01B: add D.96A's PART4_D.ZIP and UNSL.ZIP");
  });

  it('WP-920 AC6 an interactive archive in the download is ignored even when its member matches', () => {
    const interactive = buildZip([
      { name: 'ZZIACT_D.01B', data: encodeCp437(fixtureText('ZZORDR_D.01B', 'D01B')) },
    ]);
    const sourceDir = writeFolder({ ...Object.fromEntries(d01b), 'IDMD.ZIP': interactive });
    const out = tempDir('id');
    importPack({ sourceDir, outDir: out });
    const manifest = manifestOf(out);
    expect(manifest.messages).toEqual(['ZZORDR_D01B']);
    expect(manifest.source.files.find((f) => f.name === 'IDMD.ZIP')?.required).toBe(false);
  });

  it(`WP-920 archives nested deeper than ${MAX_ARCHIVE_DEPTH} levels are not opened`, () => {
    let segments: Uint8Array = d01b.get('EDSD.ZIP') as Uint8Array;
    for (let level = 1; level <= MAX_ARCHIVE_DEPTH; level++)
      segments = buildZip([{ name: `LEVEL${level}.ZIP`, data: segments }]);
    const files = [...d01b]
      .map(([name, bytes]) => ({ name, bytes: name === 'EDSD.ZIP' ? segments : bytes }))
      .map((f) => ({ ...f, sha256: sha256(f.bytes) }));
    expect(() => buildPack(files)).toThrow(/has no segment directory/);
  });
});
