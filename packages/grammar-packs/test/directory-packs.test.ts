import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { parseEdifactInterchange } from '@spur/edi-core';
import { loadGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  directoryPackRoots,
  directoryPackSource,
  directoryRelease,
  EDIFACT_PACKS_ENV,
  findDirectoryPack,
  nodePackFiles,
  OWN_PACKS_ROOT,
  type PackFiles,
} from '../src/index.ts';

// WP-826 REQ-GRM-021: generated directory packs are found locally and read one message at a time.
// The fixture packs here are invented (made-up message, segment and element); a real pack is
// never committed (Q-1095).

/** An invented message grammar of a fixture pack: UNH, one made-up segment, UNT. */
const grammar = (messageType: string): string =>
  JSON.stringify({
    grammar: 1,
    editype: 'edifact',
    messageType,
    version: 1,
    extends: null,
    title: 'Invented ping message',
    syntax: {
      charset: 'UNOC',
      separators: { segment: "'", element: '+', component: ':', repetition: '*', release: '?' },
      decimalMark: '.',
    },
    envelope: { kind: 'edifact', documentStart: 'UNH', documentEnd: 'UNT' },
    structure: [
      { record: 'UNH', min: 1, max: 1 },
      { record: 'ZPG', min: 1, max: 1 },
      { record: 'UNT', min: 1, max: 1 },
    ],
    records: {
      UNH: {
        fields: [
          { id: '0062', req: true, type: 'AN', max: 14 },
          {
            id: 'S009',
            req: true,
            composite: [
              { id: '0065', req: true, type: 'AN', max: 6 },
              { id: '0052', req: true, type: 'AN', max: 3 },
              { id: '0054', req: true, type: 'AN', max: 3 },
              { id: '0051', req: true, type: 'AN', max: 2 },
            ],
          },
        ],
      },
      ZPG: { title: 'Ping', fields: [{ id: '9901', req: true, type: 'AN', max: 10 }] },
      UNT: {
        fields: [
          { id: '0074', req: true, type: 'N', max: 6 },
          { id: '0062', req: true, type: 'AN', max: 14 },
        ],
      },
    },
  });

/** A root folder holding fixture packs for the given releases, each with one message type. */
function fixtureRoot(releases: readonly string[]): string {
  const root = mkdtempSync(join(tmpdir(), 'spur-wp826-packs-'));
  for (const release of releases) {
    mkdirSync(join(root, release));
    writeFileSync(join(root, release, 'manifest.json'), `{"release":"${release}"}\n`);
    writeFileSync(join(root, release, `ZZPING_${release}.json`), grammar(`ZZPING_${release}`));
  }
  return root;
}

/** Real file access that records every path touched. */
function recording(): { files: PackFiles; touched: string[] } {
  const touched: string[] = [];
  return {
    touched,
    files: {
      exists: (path) => {
        touched.push(path);
        return nodePackFiles.exists(path);
      },
      read: (path) => {
        touched.push(path);
        return nodePackFiles.read(path);
      },
    },
  };
}

describe('WP-826 AC3 per-message loading of directory packs', () => {
  it('WP-826 AC3 REQ-GRM-021 a cold start reads no pack file, and one message reads only its release', () => {
    const root = fixtureRoot(['D96A', 'D01B', 'D03A']);
    const { files, touched } = recording();
    const source = directoryPackSource({ roots: [root], files });
    expect(touched).toEqual([]);

    const compiled = loadGrammar('edifact/ZZPING_D01B', source).compiled;
    const input = new TextEncoder().encode(
      "UNB+UNOC:3+SENDER:ZZ+RECEIVER:ZZ+261231:1200+REF1'" +
        "UNH+1+ZZPING:D:01B:UN'ZPG+HELLO'UNT+3+1'UNZ+1+REF1'",
    );
    const parsed = parseEdifactInterchange(input, compiled);
    expect(parsed.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(parsed.documents[0]?.tree.c?.map((n) => n.rec)).toEqual(['UNH', 'ZPG', 'UNT']);

    const d01b = `${join(root, 'D01B')}${sep}`;
    expect(touched.length).toBeGreaterThan(0);
    expect(touched.filter((p) => !p.startsWith(d01b))).toEqual([]);
    expect(touched.filter((p) => p.endsWith('.json') && !p.endsWith('manifest.json'))).toEqual([
      join(root, 'D01B', 'ZZPING_D01B.json'),
      join(root, 'D01B', 'ZZPING_D01B.json'),
    ]);

    // Later lookups of the same message type are served from memory.
    const before = touched.length;
    expect(source('edifact', 'ZZPING_D01B', 1)?.messageType).toBe('ZZPING_D01B');
    expect(source('edifact', 'ZZPING_D01B')?.title).toBe('Invented ping message');
    expect(touched.length).toBe(before);
  });

  it('WP-826 AC3 REQ-GRM-021 lookups that are not in a pack read nothing or find nothing', () => {
    const root = fixtureRoot(['D01B']);
    const { files, touched } = recording();
    const source = directoryPackSource({ roots: [join(root, 'absent'), root], files });
    // Not EDIFACT, or not a directory message type: no I/O at all.
    expect(source('x12', 'ZZPING_D01B')).toBeUndefined();
    expect(source('edifact', 'ORDERS')).toBeUndefined();
    expect(source('edifact', 'ZZPING')).toBeUndefined();
    expect(touched).toEqual([]);
    // A release with no pack, a type its pack lacks, a version it does not hold.
    expect(source('edifact', 'ZZPING_D99Z')).toBeUndefined();
    expect(source('edifact', 'ZZNONE_D01B')).toBeUndefined();
    expect(source('edifact', 'ZZPING_D01B', 2)).toBeUndefined();
    expect(source('edifact', 'ZZPING_D01B', 1)?.version).toBe(1);
    // The release folder is looked up once, from the first root that holds its manifest.
    expect(touched.filter((p) => p.endsWith('manifest.json'))).toEqual([
      join(root, 'absent', 'D99Z', 'manifest.json'),
      join(root, 'D99Z', 'manifest.json'),
      join(root, 'absent', 'D01B', 'manifest.json'),
      join(root, 'D01B', 'manifest.json'),
    ]);
  });

  it('WP-826 REQ-GRM-021 message types and releases that could leave the pack folder touch no file', () => {
    const root = fixtureRoot(['D01B']);
    const { files, touched } = recording();
    const source = directoryPackSource({ roots: [root], files });
    const badTypes = [
      '../../x_D01B',
      '../D01B/ZZPING_D01B',
      '/abs/x_D01B',
      `${root}/D01B/ZZPING_D01B`,
      'ZZPI\0G_D01B',
      'ZZPING_D01B\0',
      'ZZ/ING_D01B',
      'ab/cdefgh_D01B',
      'ZZPING_D01B\n',
      'zzping_D01B',
      'ZZPING_d01b',
      'ZZPING_D01B/..',
    ];
    for (const type of badTypes) {
      expect(directoryRelease(type), JSON.stringify(type)).toBeUndefined();
      expect(source('edifact', type), JSON.stringify(type)).toBeUndefined();
    }
    const badReleases = ['../D01B', '/D01B', 'D01B/..', 'D01B\0', 'D01B\n', 'd01b', 'D1B', ''];
    for (const release of badReleases)
      expect(findDirectoryPack(release, [root], files), JSON.stringify(release)).toBeUndefined();
    expect(touched).toEqual([]);
    // The well-formed type still resolves through the same source.
    expect(source('edifact', 'ZZPING_D01B')?.messageType).toBe('ZZPING_D01B');
  });

  it('WP-826 REQ-GRM-021 a grammar file naming another message type is not served', () => {
    const root = fixtureRoot(['D01B']);
    writeFileSync(join(root, 'D01B', 'ZZPONG_D01B.json'), grammar('ZZPING_D01B'));
    expect(directoryPackSource({ roots: [root] })('edifact', 'ZZPONG_D01B')).toBeUndefined();
  });

  it('WP-826 Q-1095 packs are looked up in this package, then in SPUR_EDIFACT_PACKS', () => {
    expect(directoryRelease('ZZPING_D01B')).toBe('D01B');
    expect(directoryRelease('ORDERS')).toBeUndefined();
    expect(OWN_PACKS_ROOT.endsWith(`${join('grammar-packs', 'edifact')}${sep}`)).toBe(true);
    expect(directoryPackRoots({})).toEqual([OWN_PACKS_ROOT]);
    expect(directoryPackRoots({ [EDIFACT_PACKS_ENV]: '' })).toEqual([OWN_PACKS_ROOT]);
    expect(directoryPackRoots({ [EDIFACT_PACKS_ENV]: '/srv/packs' })).toEqual([
      OWN_PACKS_ROOT,
      '/srv/packs',
    ]);
    const root = fixtureRoot(['D01B']);
    expect(findDirectoryPack('D01B', [root])).toBe(join(root, 'D01B'));
    expect(findDirectoryPack('D96A', [root])).toBeUndefined();
    // Without options the source looks in the default roots; an unknown release is not found.
    expect(directoryPackSource()('edifact', 'ZZPING_D99Z')).toBeUndefined();
  });
});
