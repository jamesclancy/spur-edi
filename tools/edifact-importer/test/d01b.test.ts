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
  regenerateAndFingerprint,
  releaseMetadata,
  type SourceFile,
  sha256,
} from '../src/index.ts';
import {
  buildZip,
  encodeCp437,
  fixtureSourceBytes,
  fixtureText,
  tempDir,
  writeFixtureSources,
  type ZipInput,
} from './helpers.ts';

// WP-826: D.01B (Q-969), generated locally and never committed (Q-1095). Every directory text
// here is invented (test/fixtures/d01b); none comes from a UNECE file.
const sources: SourceFile[] = [...fixtureSourceBytes(undefined, 'D01B')].map(([name, bytes]) => ({
  name,
  bytes,
  sha256: sha256(bytes),
}));
const pack = buildPack(sources);
const manifest = manifestSchema.parse(JSON.parse(pack.get(MANIFEST) as string));
const sourceOf = (name: string, entries: ZipInput[]): SourceFile => {
  const bytes = buildZip(entries);
  return { name, bytes, sha256: sha256(bytes) };
};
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
    // Q-1144: D.01B's service members come from D.96A, so the sentence names them.
    expect(manifest.source.serviceSegments).toBe(
      'UNH, UNT and UNS from D422_D.96A (PART4_D.ZIP); service codes from UNSL.96A (UNSL.ZIP)',
    );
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

  it('WP-826 WP-920 AC1 REQ-GRM-011 the ED.. batch directory files are found without a release', () => {
    expect(manifest.source.files.every((f) => f.required)).toBe(true);
    // Q-1117: the checksums of the published D.01B files are known; a pack fingerprint is not.
    expect(releaseMetadata('D01B').sources?.map((f) => f.name)).toContain('EDMD.ZIP');
    expect(releaseMetadata('D01B').manifestSha256).toBeUndefined();
    // The D.01B files are not a D.96A directory: asking for that release names what is missing.
    expect(() => buildPack(sources, { release: 'D96A' })).toThrow(/has no message files/);
  });

  it('WP-826 WP-920 AC5 Q-1117 leaves out the messages that use UGH and UGT, with no release table', () => {
    // A second invented message, ZZORDX, uses the two group segments; ZZORDR stays in.
    const withGroups = (text: string): string =>
      text
        .replace('Message Type : ZZORDR', 'Message Type : ZZORDX')
        .replace(
          '0020   ZHD Order heading',
          '0015   UGH Group start                               C   1\n' +
            '0016   UGT Group end                                 C   1\n0020   ZHD Order heading',
        );
    const orderText = fixtureText('ZZORDR_D.01B', 'D01B');
    const edited = sources.map((file) =>
      file.name === 'EDMD.ZIP'
        ? sourceOf('EDMD.ZIP', [
            { name: 'ZZORDR_D.01B', data: encodeCp437(orderText) },
            { name: 'ZZORDX_D.01B', data: encodeCp437(withGroups(orderText)) },
          ])
        : file,
    );
    const skippedPack = buildPack(edited);
    const skipped = manifestSchema.parse(JSON.parse(skippedPack.get(MANIFEST) as string));
    expect(skipped.messages).toEqual(['ZZORDR_D01B']);
    expect(skipped.skipped).toEqual([{ message: 'ZZORDX_D01B', segments: ['UGH', 'UGT'] }]);
    // The grammar and code-list files are those of the plain fixture, byte for byte.
    expect([...skippedPack].filter(([p]) => p !== MANIFEST)).toEqual(
      [...pack].filter(([p]) => p !== MANIFEST),
    );
    expect(manifest.skipped).toBeUndefined();
  });

  it('WP-826 WP-920 AC8 Q-1095 imports into the chosen folder and reports other checksums', () => {
    const out = tempDir('d01b');
    const sourceDir = writeFixtureSources(undefined, 'D01B');
    // The invented fixture is not the published download: reported, not refused.
    const result = importPack({ sourceDir, outDir: out });
    expect(result.checksums?.find((c) => c.name === 'EDMD.ZIP')?.status).toBe('differs');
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
      config: releaseMetadata('D01B'),
      cacheDir: tempDir('fetch-two'),
      expected,
      fetcher: async (url) =>
        new Response(archives[url.split('/').pop() as string] as Uint8Array<ArrayBuffer>),
    });
    expect(files.map((f) => f.name).sort()).toEqual(expected.map((e) => e.name).sort());
    expect(files.find((f) => f.name === 'UNCL.ZIP')?.sha256).toBe(
      sha256(d01b.get('UNCL.ZIP') as Uint8Array),
    );
    expect(releaseMetadata('D01B').downloads[1]?.members).toEqual(['PART4_D.ZIP', 'UNSL.ZIP']);
  });

  it('WP-826 AC2 Q-1095 fetch-import refuses a download that is not the published one', async () => {
    const zip = (name: string) => ({ url: `http://fixture.invalid/${name}`, name });
    const archive = buildZip(
      [...fixtureSourceBytes(undefined, 'D01B')].map(([name, data]) => ({ name, data })),
    );
    await expect(
      fetchSources({
        config: releaseMetadata('D01B'),
        cacheDir: tempDir('fetch'),
        expected: releaseMetadata('D01B').sources,
        downloads: [zip('d01b.zip')],
        fetcher: async () => new Response(archive),
      }),
    ).rejects.toThrow(/refusing the download: .*--release D01B --source/);
    expect(
      regenerateAndFingerprint(writeFixtureSources(undefined, 'D01B'), releaseMetadata('D01B')),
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
