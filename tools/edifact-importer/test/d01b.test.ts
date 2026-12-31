import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  edifactHeaderFrom,
  hasErrors,
  parseEdifactInterchange,
  treeEquals,
  writeEdifactInterchange,
} from '@spur/edi-core';
import {
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  validateGrammarSchema,
} from '@spur/grammar';
import { runGoldenCases } from '@spur/test-fixtures';
import { describe, expect, it } from 'vitest';
import {
  buildPack,
  fetchSources,
  importPack,
  MANIFEST,
  manifestSchema,
  readSourceFiles,
  regenerateAndFingerprint,
  releaseConfig,
  type SourceFile,
  sha256,
} from '../src/index.ts';
import {
  buildZip,
  fixtureConfig,
  fixtureSourceBytes,
  tempDir,
  writeFixtureSources,
} from './helpers.ts';

// WP-826: D.01B (Q-969), generated locally and never committed (Q-1095). Every directory text
// here is invented (test/fixtures/d01b); none comes from a UNECE file.
const config = fixtureConfig('D01B');
const sources: SourceFile[] = [...fixtureSourceBytes(undefined, 'D01B')].map(([name, bytes]) => ({
  name,
  bytes,
  sha256: sha256(bytes),
}));
const pack = buildPack(sources, config);
const manifest = manifestSchema.parse(JSON.parse(pack.get(MANIFEST) as string));
const order = (): GrammarDocument =>
  validateGrammarSchema(JSON.parse(pack.get('ZZORDR_D01B.json') as string));

describe('WP-826 AC1 D.01B import of the invented fixture directory', () => {
  it('WP-826 AC1 REQ-GRM-021 every generated grammar passes validateGrammarSchema and loads', () => {
    expect(manifest.release).toBe('D01B');
    expect(manifest.messages).toEqual(['ZZORDR_D01B']);
    expect(manifest.source.files.map((f) => f.name)).toEqual([
      'EDCD.ZIP',
      'EDED.ZIP',
      'EDMD.ZIP',
      'EDSD.ZIP',
      'PART4_D.ZIP',
      'UNCL.ZIP',
      'UNSL.ZIP',
    ]);
    for (const type of manifest.messages) {
      const doc = validateGrammarSchema(JSON.parse(pack.get(`${type}.json`) as string));
      expect(doc.messageType).toBe(type);
      expect(loadGrammar(`edifact/${type}`, grammarSource([doc])).compiled).toBeDefined();
    }
  });

  it('WP-826 AC1 REQ-GRM-016 carries the fixture names and descriptions over', () => {
    const doc = order();
    expect(doc.title).toBe('Invented widget order message (UN/EDIFACT ZZORDR, D.01B)');
    expect(doc.description).toBe('Lets a widget shop ask a workshop for widgets, line by line.');
    const zhd = doc.records?.ZHD;
    expect(zhd?.title).toBe('Order heading');
    expect(zhd?.description).toBe(
      'To say which widget order this is and what kind of order it is.',
    );
    expect(zhd?.fields?.[0]).toMatchObject({
      id: '9101',
      title: 'Order kind, coded',
      description: 'Code saying whether an order is new or changes an earlier one.',
      req: true,
      codes: 'edifact_9101',
    });
    expect(zhd?.fields?.[1]?.notes).toBe('Invented fixture element. The shop picks the number.');
    const zqt = doc.records?.ZQT?.fields?.[0];
    expect(zqt?.title).toBe('Count details');
    expect(zqt?.description).toBe('How many widgets, of which kind of count.');
    expect(zqt?.composite?.map((f) => [f.id, f.type, f.max, f.req ?? false])).toEqual([
      ['9151', 'AN', 3, true],
      ['9152', 'R', 15, true],
      ['9153', 'AN', 8, false],
    ]);
    const sg1 = doc.structure?.find((n) => 'group' in n && n.group === 'SG1');
    expect(sg1).toMatchObject({
      title: 'Segment group 1',
      description: 'Who takes part in the order.',
      max: 9,
    });
    const list = JSON.parse(pack.get('codes/edifact_9121.json') as string) as {
      name: string;
      entries: Record<string, { meaning: string }>;
    };
    expect(list.name).toBe('Party role, coded');
    expect(list.entries).toEqual({
      SHP: { meaning: 'Widget shop' },
      WRK: { meaning: 'Widget workshop' },
      DLV: { meaning: 'Drop-off point' },
    });
    expect(manifest.source.serviceSegments).toMatch(/^UNH, UNT and UNS from the D\.96A /);
  });

  it('WP-826 AC1 Q-1117 reads the D.01B repeat column and closing notes', () => {
    const doc = order();
    // The segment directory gives a repeat count after the status; above 1 it becomes `repeat`.
    expect(doc.records?.ZRF?.fields?.[0]).toMatchObject({ id: 'Z913', req: true, repeat: 2 });
    expect(doc.records?.ZHD?.fields?.[1]).toMatchObject({ id: '9102', type: 'AN', max: 35 });
    expect(doc.records?.ZHD?.fields?.[1]?.repeat).toBeUndefined();
    expect(doc.records?.ZRF?.notes).toBe(
      'Two links may be given when one party has two reference numbers.',
    );
    expect(doc.records?.ZPR?.fields?.[0]?.notes).toBe(
      'Leave the value out when the price is still to be agreed.',
    );
    expect(doc.records?.ZPR?.fields?.[0]?.composite?.map((f) => f.id)).toEqual(['9161', '9162']);
  });

  it('WP-826 AC1 REQ-GRM-011 the D01B release reads the ED.. batch directory files', () => {
    expect(releaseConfig('d01b').layout).toMatchObject({
      segments: 'EDSD',
      composites: 'EDCD',
      elements: 'EDED',
      codes: 'UNCL',
    });
    // Q-1117: the checksums of the published D.01B files are known; a pack fingerprint is not.
    expect(releaseConfig('D01B').sources?.map((f) => f.name)).toContain('EDMD.ZIP');
    expect(releaseConfig('D01B').manifestSha256).toBeUndefined();
    // A D.96A-shaped folder is not a D.01B download; the error names what is missing.
    expect(() => readSourceFiles(writeFixtureSources(), config)).toThrow(/lacks EDCD\.ZIP/);
    expect(() => buildPack(sources, fixtureConfig('D96A'))).toThrow(/no TRSD\.96A|lacks|no /);
  });

  it('WP-826 AC1 Q-1117 leaves out a message that uses the undefined UGH and lists it', () => {
    const withUgh = (member: string, text: string): string =>
      member === 'ZZORDR_D.01B'
        ? text.replace(
            '0020   ZHD Order heading',
            '0015   UGH Group start                               C   1\n0020   ZHD Order heading',
          )
        : text;
    const edited = [...fixtureSourceBytes(withUgh, 'D01B')].map(([name, bytes]) => ({
      name,
      bytes,
      sha256: sha256(bytes),
    }));
    const skippedPack = manifestSchema.parse(
      JSON.parse(buildPack(edited, config).get(MANIFEST) as string),
    );
    expect(skippedPack.messages).toEqual([]);
    expect(skippedPack.skipped).toEqual([{ message: 'ZZORDR_D01B', segments: ['UGH'] }]);
    // Without the release allowing it, an undefined segment still fails the import.
    expect(() => buildPack(edited, { ...config, undefinedSegments: [] })).toThrow(
      /segment UGH is in a message/,
    );
    expect(manifest.skipped).toBeUndefined();
  });

  it('WP-826 AC1 Q-1095 imports into the chosen folder; other checksums need --accept-sources', () => {
    const out = tempDir('d01b');
    const sourceDir = writeFixtureSources(undefined, 'D01B');
    // The invented fixture is not the published download, so the known checksums refuse it.
    expect(() => importPack({ config: releaseConfig('D01B'), sourceDir, outDir: out })).toThrow(
      /EDMD\.ZIP has SHA-256/,
    );
    const result = importPack({
      config: releaseConfig('D01B'),
      sourceDir,
      outDir: out,
      acceptSources: true,
    });
    expect(result.manifest.messages).toEqual(['ZZORDR_D01B']);
    expect(readFileSync(join(out, 'ZZORDR_D01B.json'), 'utf8')).toBe(pack.get('ZZORDR_D01B.json'));
  });

  it('WP-826 AC2 Q-1117 fetch-import takes only PART4_D.ZIP and UNSL.ZIP from the D.96A archive', async () => {
    // Invented stand-ins for the two published archives. Both hold a UNCL.ZIP: the D.01B one
    // must win, so the download matches the D.01B checksums.
    const d01b = fixtureSourceBytes(undefined, 'D01B');
    const d96a = fixtureSourceBytes(undefined, 'D96A');
    const borrowed = new Set(['PART4_D.ZIP', 'UNSL.ZIP']);
    const archives: Record<string, Uint8Array> = {
      'd01b.zip': buildZip(
        [...d01b].filter(([n]) => !borrowed.has(n)).map(([name, data]) => ({ name, data })),
      ),
      'd96a.zip': buildZip([...d96a].map(([name, data]) => ({ name, data }))),
    };
    const expected = [...d01b].map(([name, bytes]) => ({
      name,
      sha256: sha256(borrowed.has(name) ? (d96a.get(name) as Uint8Array) : bytes),
      required: true,
    }));
    const files = await fetchSources({
      config: releaseConfig('D01B'),
      cacheDir: tempDir('fetch-two'),
      expected,
      fetcher: async (url) =>
        new Response(archives[url.split('/').pop() as string] as Uint8Array<ArrayBuffer>),
    });
    expect(files.map((f) => f.name).sort()).toEqual(expected.map((e) => e.name).sort());
    expect(files.find((f) => f.name === 'UNCL.ZIP')?.sha256).toBe(
      sha256(d01b.get('UNCL.ZIP') as Uint8Array),
    );
    expect(releaseConfig('D01B').downloads[1]?.members).toEqual(['PART4_D.ZIP', 'UNSL.ZIP']);
  });

  it('WP-826 AC2 Q-1095 fetch-import refuses a download that is not the published one', async () => {
    const zip = (name: string) => ({ url: `http://fixture.invalid/${name}`, name });
    const archive = buildZip(
      [...fixtureSourceBytes(undefined, 'D01B')].map(([name, data]) => ({ name, data })),
    );
    await expect(
      fetchSources({
        config: releaseConfig('D01B'),
        cacheDir: tempDir('fetch'),
        expected: releaseConfig('D01B').sources,
        downloads: [zip('d01b.zip')],
        fetcher: async () => new Response(archive),
      }),
    ).rejects.toThrow(/refusing the download: .*--release D01B --source/);
    expect(
      regenerateAndFingerprint(writeFixtureSources(undefined, 'D01B'), releaseConfig('D01B')),
    ).toEqual({ status: 'skipped', reason: 'D01B has no known manifest checksum' });
  });
});

// AC4: one ORDERS-like message of the invented directory, parsed and written back. Every value
// in the case is invented, and so is every grammar text the tree carries.
const compiled = loadGrammar('edifact/ZZORDR_D01B', grammarSource([order()])).compiled;

runGoldenCases(
  'edifact-d01b',
  (input) => {
    const parsed = parseEdifactInterchange(input, compiled);
    const issues = [...parsed.issues, ...parsed.documents.flatMap((d) => d.issues)];
    expect(hasErrors(issues)).toBe(false);
    const [interchange] = parsed.interchanges;
    if (interchange === undefined) throw new Error('no interchange');
    const written = writeEdifactInterchange(
      parsed.documents.map((d) => ({ tree: d.tree, grammar: compiled })),
      edifactHeaderFrom(interchange),
    );
    const back = parseEdifactInterchange(written.bytes, compiled);
    expect(
      back.documents.map((d) => treeEquals(d.tree, parsed.documents[0]?.tree ?? d.tree)),
    ).toEqual([true]);
    // WP-826 AC4: canonical input comes back byte for byte.
    expect(Buffer.from(written.bytes).equals(input)).toBe(true);
    return {
      tree: { interchanges: parsed.interchanges, documents: parsed.documents.map((d) => d.tree) },
      output: written.bytes,
      issues: [...issues, ...written.issues],
    };
  },
  { root: new URL('./golden-cases/', import.meta.url).pathname },
);
