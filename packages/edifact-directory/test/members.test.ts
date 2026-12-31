import { describe, expect, it } from 'vitest';
import { generateDirectory, RELEASES } from '../src/index.ts';
import { fixtureMemberNames, fixtureMembers, fixtureText } from './helpers.ts';

// WP-915: the directory members in, the grammars, code lists, manifest data and `skipped` out,
// with no I/O; since WP-920 discovery finds the release and the members. Every directory text
// is invented (test/fixtures); none comes from a UNECE file.

describe('WP-915 directory members in, grammars out', () => {
  it('WP-915 AC3 Q-1117 the D.01B members plus the D.96A service members give the grammars', () => {
    const members = fixtureMembers('D01B');
    // The two service members come from the D.96A download (Q-1117), found by discovery.
    const pack = generateDirectory(members);
    expect(pack.discovery.service.syntaxRules).toMatchObject({ name: 'D422_D.96A', own: false });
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
    const fromBytes = generateDirectory(fixtureMembers('D01B'));
    const fromText = generateDirectory(asText);
    expect([...fromText.files]).toEqual([...fromBytes.files]);
    // A plain record works too, and member names match without regard to case or folder.
    const record = Object.fromEntries(
      [...fixtureMembers('D01B')].map(([m, b]) => [`d01b/${m.toLowerCase()}`, b]),
    );
    expect([...generateDirectory(record).files]).toEqual([...fromBytes.files]);
  });

  it('WP-915 WP-920 AC5 Q-1117 messages that use UGH and UGT are listed in skipped, with no table', () => {
    // A second message that uses UGH and UGT, beside ZZORDR: the invented ZZORDR text under
    // another name, with the two group segments added.
    const withGroups = (text: string): string =>
      text
        .replace('Message Type : ZZORDR', 'Message Type : ZZORDX')
        .replace(
          '0020   ZHD Order heading',
          '0015   UGH Group start                               C   1\n' +
            '0016   UGT Group end                                 C   1\n0020   ZHD Order heading',
        );
    const members = fixtureMembers('D01B');
    const edited = fixtureMembers('D01B', (m, t) => (m === 'ZZORDR_D.01B' ? withGroups(t) : t));
    members.set('ZZORDX_D.01B', edited.get('ZZORDR_D.01B') as Uint8Array);
    const pack = generateDirectory(members);
    expect(pack.messages).toEqual(['ZZORDR_D01B']);
    expect(pack.skipped).toEqual([{ message: 'ZZORDX_D01B', segments: ['UGH', 'UGT'] }]);
    expect(pack.files.has('ZZORDX_D01B.json')).toBe(false);
  });

  it('WP-915 AC3 REQ-GRM-016 the D.96A fixture members give both invented messages', () => {
    const pack = generateDirectory(fixtureMembers('D96A'));
    expect(pack.messages).toEqual(['ZZMINI_D96A', 'ZZTEST_D96A']);
    expect(pack.skipped).toEqual([]);
  });
});

describe('WP-915 known releases', () => {
  it('WP-920 D96A and D01B keep only optional metadata', () => {
    expect(Object.keys(RELEASES)).toEqual(['D96A', 'D01B']);
    // Q-1117: D.01B takes only PART4_D.ZIP and UNSL.ZIP from the D.96A download.
    expect(RELEASES.D01B?.downloads.find((d) => d.name === 'd96a.zip')?.members).toEqual([
      'PART4_D.ZIP',
      'UNSL.ZIP',
    ]);
    expect(RELEASES.D01B?.manifestSha256).toBeUndefined();
    expect(RELEASES.D96A?.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('WP-915 AC5 Q-1095 the fixtures hold only invented ZZ messages', () => {
    for (const release of ['D96A', 'D01B'] as const) {
      const messages = fixtureMemberNames(release).filter((m) => /^[A-Z]{6}_D\./.test(m));
      expect(messages.length).toBeGreaterThan(0);
      for (const m of messages) expect(m.startsWith('ZZ')).toBe(true);
    }
  });
});
