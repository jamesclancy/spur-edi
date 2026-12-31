// WP-917: reading a UN/EDIFACT directory zip in the browser. Every zip is built here from the
// shared parser's invented fixture texts (Q-1095, AC6); none is committed.
import { generateDirectory, releaseConfig } from '@spur/edifact-directory';
import { describe, expect, it } from 'vitest';
import { unpack } from '../src/lib/grammars/edifact/archive';
import {
  DEFAULT_LIMITS,
  MAX_COMPRESSION_RATIO,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_NESTING_DEPTH,
  MAX_TOTAL_BYTES,
  RATIO_FLOOR_BYTES,
} from '../src/lib/grammars/edifact/limits';
import { normaliseEntryName } from '../src/lib/grammars/edifact/names';
import { type DirectoryRead, detectRelease, readDirectory } from '../src/lib/grammars/edifact/read';
import {
  archiveOf,
  cp437,
  exe,
  file,
  fixtureMembers,
  nested,
  patchEntry,
  patchEntryCount,
  zip,
} from './edifact-zip-helpers';

const MIB = 1024 * 1024;

/** A D.96A download: one outer zip of per-directory zips. */
const d96aZip = () => zip(nested(fixtureMembers('D96A'), archiveOf));

/** The D.01B fixture split into the D.01B download and the borrowed D.96A service files. */
function d01b() {
  const all = fixtureMembers('D01B');
  const own = Object.fromEntries(Object.entries(all).filter(([n]) => n.endsWith('.01B')));
  const borrowed = Object.fromEntries(Object.entries(all).filter(([n]) => n.endsWith('.96A')));
  return { all, own: zip(nested(own, archiveOf)), borrowed: zip(nested(borrowed, archiveOf)) };
}

const read = (...files: { name: string; bytes: Uint8Array }[]) => readDirectory(files).read;

function expectRefused(result: DirectoryRead, reason: string): string {
  expect(result).toMatchObject({ kind: 'refused', reason });
  return result.kind === 'refused' ? result.message : '';
}

describe('WP-917 AC1 an invented directory zip lists its message types', () => {
  it('WP-917 AC1 REQ-GRM-021 a D.96A zip of nested zips lists its invented messages and names', () => {
    const result = read(file('d96a.zip', d96aZip()));
    expect(result).toMatchObject({ kind: 'ok', release: 'D96A', skipped: [], ignored: [] });
    if (result.kind !== 'ok') return;
    expect(result.messages.map((m) => m.messageType)).toEqual(['ZZMINI_D96A', 'ZZTEST_D96A']);
    expect(result.messages.every((m) => m.name.length > 0 && m.type.length === 6)).toBe(true);
  });

  it('WP-917 AC1 Q-1117 a D.01B zip without the D.96A members asks for them by name', () => {
    expect(read(file('d01b.zip', d01b().own))).toEqual({
      kind: 'needs-borrowed',
      release: 'D01B',
      from: 'D96A',
      archives: ['PART4_D.ZIP', 'UNSL.ZIP'],
      members: ['D422_D.96A', 'UNSL.96A'],
      ignored: [],
    });
  });

  it('WP-917 AC1 Q-1117 with the D.96A zip as a second file the D.01B messages are listed', () => {
    const { own, borrowed } = d01b();
    const result = read(file('d01b.zip', own), file('d96a.zip', borrowed));
    expect(result).toMatchObject({ kind: 'ok', release: 'D01B' });
    if (result.kind === 'ok') {
      expect(result.messages.map((m) => m.messageType)).toEqual(['ZZORDR_D01B']);
      expect(result.messages[0]?.name).toBe('Invented widget order message');
    }
  });

  it('WP-917 AC1 Q-1117 the whole D.96A download as second file does not replace D.01B members', () => {
    const { own } = d01b();
    const full = zip({ ...nested(fixtureMembers('D96A'), archiveOf) });
    const result = read(file('d01b.zip', own), file('d96a.zip', full));
    expect(result).toMatchObject({ kind: 'ok', release: 'D01B' });
  });

  it('WP-917 AC1 Q-1117 a message using UGH is listed in skipped with its reason', () => {
    const members = fixtureMembers('D01B', (name, text) =>
      name.startsWith('ZZORDR')
        ? text.replace(
            '0020   ZHD Order heading',
            '0015   UGH Group start                               C   1\n0020   ZHD Order heading',
          )
        : text,
    );
    const result = read(file('d01b.zip', zip(nested(members, archiveOf))));
    expect(result).toMatchObject({ kind: 'ok', messages: [] });
    if (result.kind === 'ok') {
      expect(result.skipped).toEqual([
        {
          messageType: 'ZZORDR_D01B',
          type: 'ZZORDR',
          name: 'Invented widget order message',
          segments: ['UGH'],
        },
      ]);
    }
  });

  it('WP-917 AC1 the handle builds one grammar and its code lists through WP-915', () => {
    const { session } = readDirectory([file('d96a.zip', d96aZip())]);
    const built = session?.build('ZZTEST_D96A');
    const pack = generateDirectory(fixtureMembers('D96A'), releaseConfig('D96A'));
    expect(built?.grammar).toBe(pack.files.get('ZZTEST_D96A.json'));
    const paths = Object.keys(built?.codeLists ?? {});
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(built?.codeLists[path]).toBe(pack.files.get(path));
    expect(() => session?.build('NOPE_D96A')).toThrow(/no NOPE_D96A/);
  });

  it('WP-917 AC1 loose directory files picked one by one are read as members', () => {
    const files = Object.entries(fixtureMembers('D96A')).map(([name, bytes]) => file(name, bytes));
    expect(read(...files)).toMatchObject({ kind: 'ok', release: 'D96A' });
  });

  it('WP-917 AC1 files of no known release are refused; a borrowing release wins', () => {
    expectRefused(read(file('x.zip', zip({ 'README.TXT': cp437('hello') }))), 'unknown-release');
    expect(detectRelease(['ZZTEST_D.96A', 'EDSD.01B']).id).toBe('D01B');
    expect(detectRelease(['TRSD.96A']).id).toBe('D96A');
  });

  it('WP-917 AC1 a release missing a required member is refused naming it', () => {
    const members = fixtureMembers('D96A');
    delete members['TRSD.96A'];
    const result = read(file('d96a.zip', zip(members)));
    // Without TRSD.96A the release is still found from its messages.
    expect(result).toMatchObject({
      kind: 'refused',
      reason: 'missing-members',
      missing: ['TRSD.96A'],
    });
  });

  it('WP-917 AC1 a directory text the parser cannot read is refused as parse-failed', () => {
    const members = fixtureMembers('D96A', (name, text) =>
      name === 'ZZMINI_D.96A' ? text.replace(/Message Type : ZZMINI/, 'Nothing here') : text,
    );
    expectRefused(read(file('d96a.zip', zip(members))), 'parse-failed');
  });
});

describe('WP-917 entry names (deliverable 2, WP-915 review)', () => {
  it('WP-917 REQ-CON-003 backslash folders and lower case still find the member', () => {
    expect(normaliseEntryName('DIR\\sub\\edsd.01b')).toEqual({
      kind: 'member',
      path: 'DIR/sub/edsd.01b',
      key: 'EDSD.01B',
    });
    const members = fixtureMembers('D96A');
    const renamed = Object.fromEntries(
      Object.entries(members).map(([n, b]) => [`d96a\\${n.toLowerCase()}`, b]),
    );
    expect(read(file('d96a.zip', zip(renamed)))).toMatchObject({ kind: 'ok', release: 'D96A' });
  });

  it('WP-917 REQ-CON-003 `..`, absolute, drive and NUL names are unsafe; folders are skipped', () => {
    for (const name of ['../EDSD.01B', 'a/../../x', '/etc/x', '\\x', 'C:x', 'a\0b'])
      expect(normaliseEntryName(name)).toEqual({ kind: 'unsafe' });
    expect(normaliseEntryName('folder/')).toEqual({ kind: 'folder' });
    expect(normaliseEntryName('./a/./B.96A')).toEqual({
      kind: 'member',
      path: 'a/B.96A',
      key: 'B.96A',
    });
  });

  it('WP-917 two different members whose names differ only in case are refused', () => {
    const members = fixtureMembers('D96A');
    const other = cp437('another text');
    const result = read(file('d96a.zip', zip({ ...members, 'trsd.96a': other })));
    expect(expectRefused(result, 'duplicate-name')).toMatch(/TRSD\.96A.*trsd\.96a/);
  });

  it('WP-917 the same member twice with equal bytes is read once', () => {
    const members = fixtureMembers('D96A');
    const result = read(
      file('d96a.zip', zip(members)),
      file('again.zip', zip({ 'TRSD.96A': members['TRSD.96A'] as Uint8Array })),
    );
    expect(result.kind).toBe('ok');
  });
});

describe('WP-917 AC2 a self-extracting .EXE is read as data, never run', () => {
  it('WP-917 AC2 an .EXE member holding zip data is read', () => {
    const inner = d96aZip();
    const result = read(file('d96a.zip', zip({ 'D96A.EXE': exe(inner) })));
    expect(result).toMatchObject({ kind: 'ok', release: 'D96A' });
  });

  it('WP-917 AC2 a picked .exe holding zip data is read', () => {
    expect(read(file('d96a.exe', exe(d96aZip())))).toMatchObject({ kind: 'ok' });
  });

  it('WP-917 AC2 an .EXE with no zip data is refused, saying to extract it with a trusted tool', () => {
    const message = expectRefused(
      read(file('outer.zip', zip({ 'D96A.EXE': exe() }))),
      'exe-without-zip',
    );
    expect(message).toContain('outer.zip > D96A.EXE');
    expect(message).toContain('Extract it with a trusted tool on your computer');
    expectRefused(read(file('d96a.exe', exe())), 'exe-without-zip');
  });

  it('WP-917 AC2 Q-1117 the download’s PKUNZIP.EXE is passed over unread', () => {
    const members = fixtureMembers('D96A');
    const result = read(
      file('d96a.zip', zip({ ...nested(members, archiveOf), 'PKUNZIP.EXE': exe() })),
    );
    expect(result).toMatchObject({
      kind: 'ok',
      ignored: [{ source: 'd96a.zip > PKUNZIP.EXE', reason: 'program' }],
    });
  });
});

describe('WP-917 AC3 limits refuse an archive before the work passes them', () => {
  it('WP-917 AC3 each limit is a named constant', () => {
    expect(MAX_TOTAL_BYTES).toBe(256 * MIB);
    expect(MAX_ENTRY_BYTES).toBe(64 * MIB);
    expect(MAX_ENTRIES).toBe(5000);
    expect(MAX_NESTING_DEPTH).toBe(3);
    expect(MAX_COMPRESSION_RATIO).toBe(100);
    expect(RATIO_FLOOR_BYTES).toBe(MIB);
  });

  it('WP-917 AC3 REQ-CON-003 a ratio bomb is refused from its declared sizes', () => {
    const bomb = zip({ 'TRSD.96A': new Uint8Array(4 * MIB) });
    expect(expectRefused(read(file('bomb.zip', bomb)), 'ratio')).toMatch(/zip bomb/);
  });

  it('WP-917 AC3 an entry that lies about its size stops at the declared size', () => {
    const big = zip({ 'TRSD.96A': new Uint8Array(512 * 1024).fill(32) });
    const lying = patchEntry(big, 0, { size: 1000 });
    expect(expectRefused(read(file('lie.zip', lying)), 'corrupt')).toMatch(
      /more than its declared 1000/,
    );
    const short = patchEntry(zip({ 'TRSD.96A': cp437('abc') }), 0, { size: 10 });
    expect(expectRefused(read(file('short.zip', short)), 'corrupt')).toMatch(/fewer bytes/);
  });

  it('WP-917 AC3 too many entries is refused before the central directory is read', () => {
    const many = patchEntryCount(zip({ 'A.96A': cp437('a') }), MAX_ENTRIES + 1);
    expectRefused(read(file('many.zip', many)), 'entries');
  });

  it('WP-917 AC3 nesting deeper than the limit is refused before the inner zip is inflated', () => {
    let archive = zip(fixtureMembers('D96A'));
    for (let i = 0; i < MAX_NESTING_DEPTH; i++) archive = zip({ [`LEVEL${i}.ZIP`]: archive });
    expect(expectRefused(read(file('deep.zip', archive)), 'depth')).toMatch(/LEVEL0\.ZIP/);
    expect(
      readDirectory([file('ok.zip', archive)], { ...DEFAULT_LIMITS, depth: 4 }).read.kind,
    ).toBe('ok');
  });

  it('WP-917 AC3 REQ-CON-003 a `../` name is ignored, never unpacked, and reported', () => {
    const members = fixtureMembers('D96A');
    const archive = zip({ ...members, '../EVIL.96A': cp437('x') });
    expect(read(file('d96a.zip', archive))).toMatchObject({
      kind: 'ok',
      ignored: [{ source: 'd96a.zip > ../EVIL.96A', reason: 'unsafe-name' }],
    });
  });

  it('WP-917 AC3 an entry over the per-entry limit is refused', () => {
    const big = patchEntry(zip({ 'TRSD.96A': cp437('a') }), 0, {
      size: MAX_ENTRY_BYTES + 1,
      compressedSize: MAX_ENTRY_BYTES + 1,
    });
    expectRefused(read(file('big.zip', big)), 'entry-bytes');
  });

  it('WP-917 AC3 declared sizes over the total are refused before any entry is inflated', () => {
    const each = 60 * MIB;
    let archive = zip(Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`F${i}.96A`, cp437('a')])));
    for (let i = 0; i < 5; i++)
      archive = patchEntry(archive, i, { size: each, compressedSize: each });
    expect(expectRefused(read(file('total.zip', archive)), 'total-bytes')).toMatch(/256 MiB/);
  });

  it('WP-917 AC3 a picked file over the per-entry limit is refused', () => {
    const result = readDirectory([file('x.zip', new Uint8Array(2048))], {
      ...DEFAULT_LIMITS,
      entryBytes: 1024,
    }).read;
    expectRefused(result, 'entry-bytes');
  });
});

describe('WP-917 archives the reader does not support', () => {
  const one = () => zip({ 'TRSD.96A': cp437('some text') });

  it('WP-917 a file that is not a zip, or of another kind, is refused', () => {
    expectRefused(read(file('x.zip', cp437('not a zip at all, sorry'))), 'not-a-zip');
    expectRefused(read(file('notes.pdf', cp437('%PDF'))), 'not-a-zip');
  });

  it('WP-917 encrypted, unknown-method and stored-with-wrong-size entries are refused', () => {
    expectRefused(read(file('e.zip', patchEntry(one(), 0, { flags: 1 }))), 'unsupported');
    expectRefused(read(file('m.zip', patchEntry(one(), 0, { method: 12 }))), 'unsupported');
    const stored = patchEntry(one(), 0, { method: 0 });
    expectRefused(read(file('s.zip', stored)), 'corrupt');
  });

  it('WP-917 zip64 markers and damaged directories are refused', () => {
    expectRefused(read(file('z.zip', patchEntryCount(one(), 0xffff))), 'unsupported');
    const damaged = one();
    const cd = damaged.length - 22 - (46 + 'TRSD.96A'.length);
    damaged[cd] = 0;
    expectRefused(read(file('d.zip', damaged)), 'corrupt');
  });

  it('WP-917 data that is not deflate is refused as corrupt', () => {
    const archive = one();
    archive.fill(0xff, 30 + 'TRSD.96A'.length, 34 + 'TRSD.96A'.length);
    expectRefused(read(file('bad.zip', archive)), 'corrupt');
  });

  it('WP-917 unpack keeps only directory members and archives', () => {
    const { members } = unpack([
      file('a.zip', zip({ 'X.PDF': cp437('pdf'), 'Y.96A': cp437('y') })),
    ]);
    expect(members.map((m) => m.key)).toEqual(['Y.96A']);
  });
});
