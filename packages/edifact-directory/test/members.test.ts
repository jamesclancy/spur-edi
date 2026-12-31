import { SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  generateDirectory,
  RELEASES,
  type ReleaseConfig,
  readDirectoryMembers,
  releaseConfig,
  requiredMembers,
} from '../src/index.ts';
import { fixtureMemberNames, fixtureMembers, fixtureText } from './helpers.ts';

// WP-915: the directory members in, the grammars, code lists, manifest data and `skipped` out,
// with no I/O. Every directory text is invented (test/fixtures); none comes from a UNECE file.
const D01B = RELEASES.D01B as ReleaseConfig;
const D96A = RELEASES.D96A as ReleaseConfig;

describe('WP-915 directory members in, grammars out', () => {
  it('WP-915 AC3 Q-1117 the D.01B members plus the D.96A service members give the grammars', () => {
    const members = fixtureMembers('D01B');
    // The two service members come from the D.96A download (Q-1117).
    expect(D01B.borrowed).toEqual({ release: 'D96A', members: ['D422_D.96A', 'UNSL.96A'] });
    for (const name of D01B.borrowed?.members ?? []) expect(members.has(name)).toBe(true);
    const pack = generateDirectory(members, D01B);
    expect(pack.messages).toEqual(['ZZORDR_D01B']);
    expect(pack.skipped).toEqual([]);
    expect(pack.codeLists.length).toBeGreaterThan(0);
    expect([...pack.files.keys()]).toContain('ZZORDR_D01B.json');
    for (const id of pack.codeLists) expect(pack.files.has(`codes/${id}.json`)).toBe(true);
    const doc = JSON.parse(pack.files.get('ZZORDR_D01B.json') as string) as { title: string };
    expect(doc.title).toBe('Invented widget order message (UN/EDIFACT ZZORDR, D.01B)');
  });

  it('WP-915 AC3 REQ-GRM-011 decoded text and code page 437 bytes give the same output', () => {
    const asText = new Map(fixtureMemberNames('D01B').map((m) => [m, fixtureText(m, 'D01B')]));
    const fromBytes = generateDirectory(fixtureMembers('D01B'), D01B);
    const fromText = generateDirectory(asText, D01B);
    expect([...fromText.files]).toEqual([...fromBytes.files]);
    // A plain record works too, and member names match without regard to case or folder.
    const record = Object.fromEntries(
      [...fixtureMembers('D01B')].map(([m, b]) => [`d01b/${m.toLowerCase()}`, b]),
    );
    expect([...generateDirectory(record, D01B).files]).toEqual([...fromBytes.files]);
  });

  it('WP-915 AC3 Q-1117 a message that uses UGH is listed in skipped with its missing segments', () => {
    const withUgh = (member: string, text: string): string =>
      member === 'ZZORDR_D.01B'
        ? text.replace(
            '0020   ZHD Order heading',
            '0015   UGH Group start                               C   1\n0020   ZHD Order heading',
          )
        : text;
    const pack = generateDirectory(fixtureMembers('D01B', withUgh), D01B);
    expect(pack.messages).toEqual([]);
    expect(pack.skipped).toEqual([{ message: 'ZZORDR_D01B', segments: ['UGH'] }]);
    expect(pack.files.has('ZZORDR_D01B.json')).toBe(false);
  });

  it('WP-915 AC3 REQ-GRM-016 the D.96A fixture members give both invented messages', () => {
    const pack = generateDirectory(fixtureMembers('D96A'), D96A);
    expect(pack.messages).toEqual(['ZZMINI_D96A', 'ZZTEST_D96A']);
    expect(pack.skipped).toEqual([]);
  });

  it('WP-915 AC4 a missing required member gives a typed error naming the member and release', () => {
    expect(requiredMembers(D01B)).toEqual([
      'EDSD.01B',
      'EDCD.01B',
      'EDED.01B',
      'UNSL.96A',
      'D422_D.96A',
    ]);
    for (const missing of requiredMembers(D01B)) {
      const members = fixtureMembers('D01B');
      members.delete(missing);
      let error: unknown;
      try {
        readDirectoryMembers(members, D01B);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(SpurError);
      expect(error).toMatchObject({
        code: 'NOT_FOUND',
        details: { release: 'D01B', missing: [missing] },
      });
      expect((error as Error).message).toContain(missing);
      expect((error as Error).message).toContain('D01B');
    }
  });

  it('WP-915 AC4 no message files or no code lists is a typed error naming the release', () => {
    const noMessages = fixtureMembers('D01B');
    noMessages.delete('ZZORDR_D.01B');
    expect(() => readDirectoryMembers(noMessages, D01B)).toThrow(
      /the D01B directory has no message files/,
    );
    const noCodes = fixtureMembers('D01B');
    noCodes.delete('UNCL.01B');
    expect(() => readDirectoryMembers(noCodes, D01B)).toThrow(
      /the D01B directory has no UNCL\.01B/,
    );
    // D.96A members are not a D.01B directory.
    expect(() => readDirectoryMembers(fixtureMembers('D96A'), D01B)).toThrow(
      /the D01B directory has no EDSD\.01B, EDCD\.01B, EDED\.01B/,
    );
  });
});

describe('WP-915 release configurations', () => {
  it('WP-915 D96A and D01B name their required and optional files', () => {
    expect(releaseConfig('d96a').required).toContain('TRSD.ZIP');
    expect(releaseConfig('D96A').optional).toContain('README.TXT');
    expect(releaseConfig('D01B').required).toContain('EDSD.ZIP');
    expect(releaseConfig('D01B').optional).toContain('PART4.ZIP');
    expect(D96A.borrowed).toBeUndefined();
    expect(requiredMembers(D96A)).toEqual([
      'TRSD.96A',
      'TRCD.96A',
      'TRED.96A',
      'UNSL.96A',
      'D422_D.96A',
    ]);
    // Q-1117: D.01B takes only PART4_D.ZIP and UNSL.ZIP from the D.96A download.
    expect(D01B.downloads.find((d) => d.name === 'd96a.zip')?.members).toEqual([
      'PART4_D.ZIP',
      'UNSL.ZIP',
    ]);
    expect(() => releaseConfig('D99Z')).toThrow(/unknown release "D99Z"; known: D96A, D01B/);
  });

  it('WP-915 AC5 Q-1095 the fixtures hold only invented ZZ messages', () => {
    for (const release of ['D96A', 'D01B'] as const) {
      const messages = fixtureMemberNames(release).filter((m) => /^[A-Z]{6}_D\./.test(m));
      expect(messages.length).toBeGreaterThan(0);
      for (const m of messages) expect(m.startsWith('ZZ')).toBe(true);
    }
  });
});
