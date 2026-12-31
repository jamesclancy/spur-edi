import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CodecRegistry, edifactCodec, parseEdifactInterchange } from '@spur/edi-core';
import { type GrammarDocument, grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  buildPack,
  discoverSources,
  discoveryTexts,
  generatePack,
  IMPORTER_VERSION,
  importPack,
  MANIFEST,
  manifestSchema,
  parseDirectory,
  RELEASES,
  readManifest,
  readSourceFiles,
  regenerateAndCompare,
  regenerateAndFingerprint,
  releaseMetadata,
  type SourceFile,
  sha256,
  toJson,
  verifyPack,
  verifySources,
} from '../src/index.ts';
import { config, fixtureSourceBytes, tempDir, writeFixtureSources } from './helpers.ts';

const GOLDEN = new URL('./golden/ZZTEST_D96A.json', import.meta.url);

const sourcesFrom = (edit?: (member: string, text: string) => string): SourceFile[] =>
  [...fixtureSourceBytes(edit)].map(([name, bytes]) => ({ name, bytes, sha256: sha256(bytes) }));

const pack = buildPack(sourcesFrom());
const grammar = (type: string): GrammarDocument =>
  parseGrammar(
    pack.get(type.endsWith('_D96A') ? `${type}.json` : `${type}_D96A.json`) ?? '',
    'json',
  );
const manifest = manifestSchema.parse(JSON.parse(pack.get(MANIFEST) as string));

describe('AC1 one grammar per message', () => {
  it('WP-111 AC1 REQ-GRM-011 REQ-GRM-001 every message gives a grammar that passes parseGrammar and loads', () => {
    expect(manifest.messages).toEqual(['ZZMINI_D96A', 'ZZTEST_D96A']);
    const docs = manifest.messages.map(grammar);
    const source = grammarSource(docs);
    for (const doc of docs) {
      expect(doc.envelope).toEqual({ kind: 'edifact', documentStart: 'UNH', documentEnd: 'UNT' });
      expect(loadGrammar(`edifact/${doc.messageType}`, source).compiled).toBeDefined();
    }
  });

  it('WP-111 AC1 REQ-GRM-016 carries directory titles and descriptions on message, groups, segments and elements', () => {
    const doc = grammar('ZZTEST');
    expect(doc.title).toBe('Invented test message (UN/EDIFACT ZZTEST, D.96A)');
    expect(doc.description).toBe(
      'A message for counting widgets between two invented parties.\n\nIt has a second paragraph.',
    );
    const sg1 = doc.structure?.[1];
    expect(sg1).toMatchObject({
      group: 'SG1',
      title: 'Segment group 1',
      description: 'A group of segments describing one widget.',
      min: 1,
      max: 99,
    });
    const wgt = doc.records?.WGT;
    expect(wgt?.title).toBe('Widget details');
    expect(wgt?.description).toBe(
      'To give the details of one widget in an invented fixture message.',
    );
    expect(wgt?.fields?.[0]).toMatchObject({
      id: 'Z901',
      title: 'Widget identification',
      description: 'Identification of a widget by code and name, code preferred.',
      req: true,
    });
    expect(wgt?.fields?.[0]?.composite?.[1]).toEqual({
      id: '9002',
      title: 'Widget name',
      description: 'Name of the widget in plain language, as the maker spells it.',
      notes: 'Invented fixture element for the importer tests. A second sentence of the note.',
      type: 'AN',
      max: 35,
    });
    expect(wgt?.fields?.[1]).toMatchObject({
      id: '9003',
      title: 'Widget count',
      type: 'R',
      max: 6,
    });
    expect(wgt?.fields?.[2]).toMatchObject({
      id: '9004',
      type: 'A',
      min: 3,
      max: 3,
      codes: 'edifact_9004',
    });
  });

  it('WP-111 REQ-GRM-016 Q-031 takes UNH, UNT and UNS from the syntax rules, documented from UNSL', () => {
    const doc = grammar('ZZTEST');
    expect(Object.keys(doc.records ?? {})).toEqual(['UNH', 'WGT', 'NTE', 'UNS', 'UNT']);
    const unh = doc.records?.UNH;
    expect(unh?.title).toBe('Message Start');
    expect(unh?.fields?.[1]?.composite?.[0]).toEqual({
      id: '0065',
      title: 'Message kind code',
      description: 'Code naming a type of message.',
      req: true,
      type: 'AN',
      max: 6,
      codes: 'edifact_0065',
    });
    expect(unh?.fields?.[1]?.composite?.[1]).toMatchObject({
      id: '0052',
      title: 'Message version code',
      description: 'Version of the message type',
    });
    expect(doc.records?.UNT?.fields?.[0]).toMatchObject({
      id: '0074',
      type: 'R',
      max: 6,
      req: true,
    });
    expect(doc.records?.UNS?.fields?.[0]).toMatchObject({ id: '0081', codes: 'edifact_0081' });
  });

  it('WP-111 SPEC-Q-212 makes repeated field ids unique with an occurrence suffix', () => {
    const nte = grammar('ZZTEST').records?.NTE;
    expect(nte?.fields?.map((f) => f.id)).toEqual(['9001', 'Z902', '9001_2']);
    expect(nte?.fields?.[1]?.composite?.map((f) => f.id)).toEqual(['9005', '9005_2', '9005_3']);
    expect(nte?.fields?.[1]?.composite?.[1]?.title).toBe('Free note');
  });

  it('WP-111 REQ-GRM-011 snapshot of the generated ZZTEST grammar', () => {
    const text = pack.get('ZZTEST_D96A.json') as string;
    if (process.env.SPUR_GOLDEN_UPDATE === '1') {
      mkdirSync(new URL('./golden/', import.meta.url), { recursive: true });
      writeFileSync(GOLDEN, text);
    }
    expect(text).toBe(readFileSync(GOLDEN, 'utf8'));
  });
});

describe('AC3 code lists', () => {
  it('WP-111 AC3 REQ-CL-002 generates one file per list with a meaning per code (Q-031 format)', () => {
    expect(manifest.codeLists).toEqual([
      'edifact_0051',
      'edifact_0065',
      'edifact_0081',
      'edifact_9001',
      'edifact_9004',
    ]);
    expect(JSON.parse(pack.get('codes/edifact_9001.json') as string)).toEqual({
      code: 'edifact_9001',
      name: 'Widget kind, coded',
      columns: ['meaning'],
      entries: {
        A: { meaning: 'Small widget' },
        B: { meaning: 'Large widget with a name that runs on and on until it wraps' },
        '10': { meaning: 'Spare widget' },
        '11': { meaning: 'Broken widget' },
      },
    });
  });

  it('WP-111 AC3 REQ-CL-002 every codes reference names a generated list', () => {
    const lists = new Set(manifest.codeLists);
    const refs = manifest.messages.flatMap((type) =>
      Object.values(grammar(type).records ?? {}).flatMap((r) =>
        (r.fields ?? [])
          .flatMap((f) => [f, ...(f.composite ?? [])])
          .flatMap((f) => (f.codes ? [f.codes] : [])),
      ),
    );
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(lists.has(ref)).toBe(true);
  });

  it('WP-111 REQ-GRM-011 keeps the first definition of a repeated code and lays JSON out as Biome does', () => {
    const generated = generatePack(
      {
        ...parseDirectory(discoveryTexts(discoverSources(sourcesFrom()))),
        messages: [],
        codeLists: new Map([
          [
            '9001',
            {
              id: '9001',
              name: 'X',
              codes: [
                { code: 'A', name: 'one' },
                { code: 'A', name: 'two' },
              ],
            },
          ],
        ]),
      },
      config,
    );
    expect(generated.files.get('codes/edifact_9001.json')).toContain(
      '"A": {\n      "meaning": "one"\n    }',
    );
    expect(toJson({ a: [], b: {}, c: ['x', 1, null], d: [{ e: 1 }] })).toBe(
      '{\n  "a": [],\n  "b": {},\n  "c": ["x", 1, null],\n  "d": [\n    {\n      "e": 1\n    }\n  ]\n}\n',
    );
    expect(
      toJson({ long: Array.from({ length: 30 }, (_, i) => `item${i}`) }).split('\n').length,
    ).toBe(35);
  });
});

describe('AC6 generated grammar through the EDIFACT codec', () => {
  it('WP-111 AC6 REQ-GRM-011 an invented interchange parses without structure issues', () => {
    const doc = grammar('ZZTEST');
    const compiled = loadGrammar('edifact/ZZTEST_D96A', grammarSource([doc])).compiled;
    const body = "UNH+1+ZZTEST:D:96A:UN'WGT+A:Gadget+12+RED'NTE+B+Line one:Line two'UNS+S'UNT+5+1'";
    const input = new TextEncoder().encode(
      `UNB+UNOC:3+SENDER:ZZ+RECEIVER:ZZ+261222:1200+REF1'${body}UNZ+1+REF1'`,
    );
    const result = parseEdifactInterchange(input, compiled);
    expect(new CodecRegistry().register(edifactCodec).get('edifact')).toBe(edifactCodec);
    expect(result.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(result.documents).toHaveLength(1);
    const tree = result.documents[0]?.tree;
    expect(tree?.c?.map((n) => n.rec)).toEqual(['UNH', 'SG1', 'UNS', 'UNT']);
  });
});

describe('AC7 description limit in generated output', () => {
  it('WP-111 AC7 REQ-GRM-015 cuts a long directory description and lists it in the manifest', () => {
    const long = `${'A widget sentence that keeps going. '.repeat(150)}`;
    const edited = buildPack(
      sourcesFrom((member, text) =>
        member === 'TRED.96A'
          ? text.replace('Desc: Number of widgets.', `Desc: Number of widgets. ${long}`)
          : text,
      ),
    );
    const doc = parseGrammar(edited.get('ZZTEST_D96A.json') as string, 'json');
    const count = doc.records?.WGT?.fields?.[1]?.description ?? '';
    expect(count.length).toBeLessThanOrEqual(4000);
    expect(count.endsWith('going.')).toBe(true);
    const cut = manifestSchema.parse(JSON.parse(edited.get(MANIFEST) as string)).cut;
    expect(cut).toEqual([
      { kind: 'element', id: '9003', length: 'Number of widgets. '.length + long.trimEnd().length },
    ]);
  });
});

describe('AC4 and AC5 reproducible pack with a manifest', () => {
  it('WP-111 AC5 REQ-GRM-011 the manifest names the release and every source and generated checksum', () => {
    expect(manifest.release).toBe('D96A');
    expect(manifest.source.label).toBe('UN/EDIFACT D.96A directory');
    expect(manifest.importer).toEqual({
      name: '@spur/edifact-importer',
      version: IMPORTER_VERSION,
    });
    const bytes = fixtureSourceBytes();
    expect(manifest.source.files.map((f) => f.name)).toEqual([...bytes.keys()].sort());
    for (const file of manifest.source.files) {
      expect(file.sha256).toBe(sha256(bytes.get(file.name) as Uint8Array));
      expect(file.required).toBe(file.name !== 'README.TXT');
    }
    expect(manifest.files.map((f) => f.path).sort()).toEqual(
      [...pack.keys()].filter((p) => p !== MANIFEST).sort(),
    );
    for (const file of manifest.files)
      expect(file.sha256).toBe(sha256(Buffer.from(pack.get(file.path) as string)));
  });

  it('WP-920 AC7 Q-1144 the D96A fixture manifest is byte-identical to the one before discovery', () => {
    // SHA-256 of this manifest as the release-table importer generated it (main before WP-920):
    // the same files, flags, sentence and order, so a real D.96A pack keeps its fingerprint.
    expect(sha256(Buffer.from(pack.get(MANIFEST) as string, 'utf8'))).toBe(
      '1ae6614eff25f4c22d9b176c9dbcf238f5ccb653b97ea4a7fc0b861aef5838a3',
    );
    expect(manifest.source.serviceSegments).toBe(RELEASES.D96A?.serviceSegments);
  });

  it('WP-111 AC4 REQ-GRM-011 importing twice gives byte-identical output and the checks pass', () => {
    const sources = writeFixtureSources();
    const out = tempDir('out');
    importPack({ sourceDir: sources, outDir: out });
    const first = new Map([...pack.keys()].map((p) => [p, readFileSync(join(out, p))]));
    importPack({ sourceDir: sources, outDir: out });
    for (const [path, bytes] of first)
      expect(readFileSync(join(out, path)).equals(bytes)).toBe(true);
    expect(verifyPack(out)).toEqual([]);
    expect(regenerateAndCompare(out, sources)).toEqual({
      status: 'compared',
      differences: [],
    });
    expect(regenerateAndCompare(out, join(sources, 'absent'))).toEqual({
      status: 'skipped',
      reason: `no cached sources at ${join(sources, 'absent')}`,
    });
    const empty = tempDir('empty');
    expect(regenerateAndCompare(out, empty).status).toBe('skipped');
    expect(() => regenerateAndCompare(out, empty, { requireSources: true })).toThrow(
      /source folder .* holds no source files/,
    );
    expect(regenerateAndCompare(out, sources, { requireSources: true }).status).toBe('compared');
  });

  it('WP-111 AC4 the checks report changed, missing, unlisted and stale files', () => {
    const sources = writeFixtureSources();
    const out = tempDir('out');
    importPack({ sourceDir: sources, outDir: out });
    writeFileSync(join(out, 'ZZMINI_D96A.json'), '{}\n');
    rmSync(join(out, 'codes/edifact_9004.json'));
    writeFileSync(join(out, 'codes/extra.json'), '{}\n');
    expect(verifyPack(out)).toEqual([
      'ZZMINI_D96A.json does not match its SHA-256',
      'codes/edifact_9004.json is missing',
      'codes/extra.json is not in the manifest',
    ]);
    expect(regenerateAndCompare(out, sources)).toEqual({
      status: 'compared',
      differences: [
        'ZZMINI_D96A.json differs from the regenerated file',
        'codes/edifact_9004.json is generated but not committed',
        'codes/extra.json is committed but not generated',
      ],
    });
    importPack({ sourceDir: sources, outDir: out });
    expect(existsSync(join(out, 'codes/extra.json'))).toBe(false);
    expect(verifyPack(out)).toEqual([]);
    rmSync(join(out, MANIFEST));
    expect(verifyPack(out)).toEqual([`${join(out, MANIFEST)} is missing`]);
    expect(regenerateAndCompare(out, sources)).toEqual({
      status: 'compared',
      differences: [`${MANIFEST} is missing`],
    });
  });

  it('WP-111 AC4 an import refuses sources whose checksums differ from the manifest unless accepted', () => {
    const out = tempDir('out');
    importPack({ sourceDir: writeFixtureSources(), outDir: out });
    const changed = writeFixtureSources((member, text) =>
      member === 'TRED.96A' ? text.replace('Number of widgets.', 'Count of widgets.') : text,
    );
    expect(() => importPack({ sourceDir: changed, outDir: out })).toThrow(
      /TRED.ZIP has SHA-256 [0-9a-f]{64}, the manifest expects/,
    );
    importPack({ sourceDir: changed, outDir: out, acceptSources: true });
    expect(readManifest(out)?.source.files.find((f) => f.name === 'TRED.ZIP')?.sha256).toBe(
      sha256(readFileSync(join(changed, 'TRED.ZIP'))),
    );
  });

  it('WP-920 AC8 Q-1095 a first import reports differences from the published checksums and imports', () => {
    const sources = writeFixtureSources();
    const out = tempDir('out');
    const result = importPack({ sourceDir: sources, outDir: out });
    expect(verifyPack(out)).toEqual([]);
    // The invented fixture is not the published download: reported, not refused.
    const part4 = result.checksums?.find((c) => c.name === 'PART4_D.ZIP');
    expect(part4).toMatchObject({
      status: 'differs',
      expected: expect.stringMatching(/^2cf7d135/),
    });
    expect(result.checksums?.map((c) => c.status)).not.toContain('matches');
    // Once the pack exists, its own manifest is the reference, and nothing is reported.
    const again = importPack({ sourceDir: sources, outDir: out });
    expect(again.checksums).toBeUndefined();
  });

  it('Q-1095 regeneration compares the manifest with the release fingerprint', () => {
    const sources = writeFixtureSources();
    const fingerprint = sha256(Buffer.from(pack.get(MANIFEST) as string, 'utf8'));
    expect(regenerateAndFingerprint(sources, { ...config, manifestSha256: fingerprint })).toEqual({
      status: 'compared',
      differences: [],
    });
    expect(
      regenerateAndFingerprint(sources, { ...config, manifestSha256: 'a'.repeat(64) }),
    ).toEqual({
      status: 'compared',
      differences: [
        `${MANIFEST} has SHA-256 ${fingerprint}, the release expects ${'a'.repeat(64)}`,
      ],
    });
    expect(regenerateAndFingerprint(sources, config)).toEqual({
      status: 'skipped',
      reason: 'D96A has no known manifest checksum',
    });
    const empty = tempDir('empty');
    expect(regenerateAndFingerprint(empty, config)).toEqual({
      status: 'skipped',
      reason: `no cached sources at ${empty}`,
    });
    expect(() => regenerateAndFingerprint(empty, config, { requireSources: true })).toThrow(
      /holds no source files/,
    );
    // The real release refuses sources that are not the published download.
    expect(() => regenerateAndFingerprint(sources, 'D96A')).toThrow(
      /source files do not match the manifest/,
    );
    expect(regenerateAndFingerprint(sources, 'D01B')).toEqual({
      status: 'skipped',
      reason: 'D01B has no known manifest checksum',
    });
  });

  it('WP-111 REQ-GRM-011 reports bad manifests, folders, releases and unexpected sources', () => {
    const out = tempDir('out');
    writeFileSync(join(out, MANIFEST), '{"format":2}');
    expect(() => readManifest(out)).toThrow(/not a valid pack manifest/);
    expect(() => readSourceFiles(join(out, 'none'))).toThrow(/cannot be read/);
    expect(releaseMetadata('D03A')).toMatchObject({ known: false, downloads: [] });
    expect(releaseMetadata('d96a').id).toBe('D96A');
    const files = sourcesFrom();
    expect(() => verifySources(files, [])).toThrow(/PART4_D.ZIP is not in the manifest/);
    expect(() =>
      verifySources([], [{ name: 'TRSD.ZIP', sha256: 'a'.repeat(64), required: true }]),
    ).toThrow(/TRSD.ZIP is missing/);
    expect(() =>
      verifySources([], [{ name: 'README.TXT', sha256: 'a'.repeat(64), required: false }]),
    ).not.toThrow();
  });

  it('WP-111 WP-920 REQ-GRM-011 refuses a message of another release; skips a segment nobody defines', () => {
    const otherRelease = sourcesFrom((member, text) =>
      member === 'ZZMINI_D.96A' ? text.replace('Release      : 96A', 'Release      : 01B') : text,
    );
    expect(() => buildPack(otherRelease)).toThrow(/ZZMINI_D\.96A says version D release 01B/);
    const unknown = sourcesFrom((member, text) =>
      member === 'ZZMINI_D.96A' ? text.replace('WGT Widget details', 'QQQ Unknown segment') : text,
    );
    const skipped = manifestSchema.parse(JSON.parse(buildPack(unknown).get(MANIFEST) as string));
    expect(skipped.messages).toEqual(['ZZTEST_D96A']);
    expect(skipped.skipped).toEqual([{ message: 'ZZMINI_D96A', segments: ['QQQ'] }]);
    const twice = sourcesFrom((member, text) =>
      member === 'UNSL.96A' ? text.replace('0081', '9001') : text,
    );
    expect(() => buildPack(twice)).toThrow(/code list 9001 is defined twice/);
  });

  it('WP-111 WP-920 REQ-GRM-011 needs message files, code lists and every directory part', () => {
    const files = sourcesFrom();
    const without = (name: string) => files.filter((f) => f.name !== name);
    expect(() => buildPack(without('TRMD.ZIP'))).toThrow(/has no message files/);
    expect(() => buildPack(without('UNCL.ZIP'))).toThrow(/has no code lists/);
    expect(() => buildPack(without('TRSD.ZIP'))).toThrow(/has no segment directory/);
  });
});
