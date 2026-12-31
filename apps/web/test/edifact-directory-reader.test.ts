// WP-917: reading a UN/EDIFACT directory zip in the browser. Every zip is built here from the
// shared parser's invented fixture texts (Q-1095, AC6); none is committed. Which member fills
// which role, and which release it is, is WP-920's discovery: the reader keeps no release table.
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateDirectory, RELEASES } from '@spur/edifact-directory';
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
import {
  type DirectoryRead,
  type ReadOptions,
  readDirectory,
} from '../src/lib/grammars/edifact/read';
import {
  archiveOf,
  cp437,
  exe,
  file,
  fixtureMembers,
  nested,
  patchEntry,
  patchEntryCount,
  release99Z,
  split,
  zip,
} from './edifact-zip-helpers';

const MIB = 1024 * 1024;
type Picked = { name: string; bytes: Uint8Array };

/** The `TR..` fixture as a download: one outer zip of per-directory zips. */
const trZip = () => zip(nested(fixtureMembers('D96A'), archiveOf));

/** The `ED..` fixture: its own files as a download, and the other-release service files. */
function ed() {
  const { own, other } = split(fixtureMembers('D01B'), '.01B');
  return { own: zip(nested(own, archiveOf)), service: zip(nested(other, archiveOf)) };
}

const zip99Z = () => zip(nested(release99Z(), archiveOf));

const readWith = async (options: ReadOptions, ...files: Picked[]) =>
  (await readDirectory(files, options)).read;
const read = (...files: Picked[]) => readWith({}, ...files);

function expectRefused(result: DirectoryRead, reason: string): string {
  expect(result).toMatchObject({ kind: 'refused', reason });
  return result.kind === 'refused' ? result.message : '';
}

describe('WP-917 AC1 invented directory zips list their message types', () => {
  it('WP-917 AC1 REQ-GRM-021 a TR.. zip of nested zips lists its invented messages and names', async () => {
    const result = await read(file('tr.zip', trZip()));
    expect(result).toMatchObject({ kind: 'ok', release: 'D96A', skipped: [], ignored: [] });
    if (result.kind !== 'ok') return;
    expect(result.messages.map((m) => m.messageType)).toEqual(['ZZMINI_D96A', 'ZZTEST_D96A']);
    expect(result.messages.every((m) => m.name.length > 0 && m.type.length === 6)).toBe(true);
    expect(result.service.syntaxRules).toMatchObject({ own: true });
  });

  it('WP-917 AC1 REQ-GRM-021 an invented release no table knows is read', async () => {
    const result = await read(file('zz.zip', zip99Z()));
    expect(result).toMatchObject({
      kind: 'ok',
      release: 'D99Z',
      label: 'UN/EDIFACT D.99Z directory',
      checksums: { known: false },
    });
    if (result.kind === 'ok')
      expect(result.messages.map((m) => m.messageType)).toEqual(['ZZMINI_D99Z', 'ZZTEST_D99Z']);
  });

  it('WP-917 AC1 Q-1117 an ED.. zip without syntax rules or service codes needs files', async () => {
    const result = await read(file('ed.zip', ed().own));
    expect(result).toMatchObject({
      kind: 'needs-files',
      release: 'D01B',
      roles: ['syntaxRules', 'serviceCodes'],
    });
    if (result.kind !== 'needs-files') return;
    // The archives and the hint come from discovery and its release metadata (WP-920).
    expect(result.archives.length).toBeGreaterThan(0);
    for (const archive of result.archives) expect(result.message).toContain(archive);
    expect(result.hint).toBeDefined();
  });

  it('WP-917 AC1 Q-1117 with the service files as a second pick the ED.. messages are listed', async () => {
    const { own, service } = ed();
    const result = await read(file('ed.zip', own), file('service.zip', service));
    expect(result).toMatchObject({ kind: 'ok', release: 'D01B' });
    if (result.kind !== 'ok') return;
    expect(result.messages.map((m) => m.messageType)).toEqual(['ZZORDR_D01B']);
    expect(result.messages[0]?.name).toBe('Invented widget order message');
    // WP-920: the result says where the service segments came from.
    expect(result.service.syntaxRules).toEqual({
      name: 'D422_D.96A',
      source: 'service.zip > D422.ZIP > D422_D.96A',
      release: 'D.96A',
      own: false,
    });
    expect(result.service.serviceCodes).toMatchObject({
      source: 'service.zip > UNSL.ZIP > UNSL.96A',
      own: false,
    });
  });

  it('WP-917 AC1 a message using a segment no input defines is listed in skipped', async () => {
    const members = fixtureMembers('D01B', (name, text) =>
      name.startsWith('ZZORDR')
        ? text.replace(
            '0020   ZHD Order heading',
            '0015   UGH Group start                               C   1\n0020   ZHD Order heading',
          )
        : text,
    );
    // ZZORDR is the only message, so every message is skipped: discovery refuses that.
    expectRefused(await read(file('ed.zip', zip(nested(members, archiveOf)))), 'all-skipped');
    const both = fixtureMembers('D96A', (name, text) =>
      name.startsWith('ZZMINI')
        ? text.replace(
            '0020   WGT Widget details',
            `0015   ${'UGH Group start'.padEnd(46)}C   1\n0020   WGT Widget details`,
          )
        : text,
    );
    const result = await read(file('tr.zip', zip(nested(both, archiveOf))));
    expect(result).toMatchObject({ kind: 'ok' });
    if (result.kind === 'ok') {
      expect(result.messages.map((m) => m.messageType)).toEqual(['ZZTEST_D96A']);
      expect(result.skipped).toEqual([
        expect.objectContaining({ messageType: 'ZZMINI_D96A', segments: ['UGH'] }),
      ]);
    }
  });

  it('WP-917 AC1 the handle builds one grammar and its code lists through WP-915', async () => {
    const { session } = await readDirectory([file('tr.zip', trZip())]);
    const built = session?.build('ZZTEST_D96A');
    const pack = generateDirectory(fixtureMembers('D96A'));
    expect(built?.grammar).toBe(pack.files.get('ZZTEST_D96A.json'));
    const paths = Object.keys(built?.codeLists ?? {});
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(built?.codeLists[path]).toBe(pack.files.get(path));
    expect(() => session?.build('NOPE_D96A')).toThrow(/no NOPE_D96A/);
  });

  it('WP-917 AC1 loose directory files picked one by one are read as members', async () => {
    const files = Object.entries(fixtureMembers('D96A')).map(([name, bytes]) => file(name, bytes));
    expect(await read(...files)).toMatchObject({ kind: 'ok', release: 'D96A' });
  });

  it('WP-917 AC1 files with no directory member need the message files', async () => {
    expect(await read(file('x.zip', zip({ 'README.TXT': cp437('hello') })))).toMatchObject({
      kind: 'needs-files',
      roles: ['messages'],
    });
  });

  it('WP-917 AC1 a release missing its segment directory needs it, by role', async () => {
    const members = fixtureMembers('D96A');
    delete members['TRSD.96A'];
    expect(await read(file('tr.zip', zip(members)))).toMatchObject({
      kind: 'needs-files',
      release: 'D96A',
      roles: ['segments'],
    });
  });

  it('WP-917 AC1 a message file whose own release differs from its name is refused', async () => {
    const members = fixtureMembers('D96A', (name, text) =>
      name === 'ZZMINI_D.96A' ? text.replace('Release      : 96A', 'Release      : 97A') : text,
    );
    expect(expectRefused(await read(file('tr.zip', zip(members))), 'release-mismatch')).toMatch(
      /ZZMINI_D\.96A/,
    );
  });

  it('WP-917 AC1 a directory text the parser cannot read is refused as parse-failed', async () => {
    const members = fixtureMembers('D96A', (name, text) =>
      name === 'ZZMINI_D.96A' ? text.replace(/Message Type : ZZMINI/, 'Nothing here') : text,
    );
    expectRefused(await read(file('tr.zip', zip(members))), 'parse-failed');
  });

  it('WP-917 AC1 WP-920 members inside an interactive archive are ignored and listed', async () => {
    const { own, service } = ed();
    const interactive = zip({ 'ZZORDR_D.01B': cp437('an invented interactive file') });
    const download = zip({ 'ED.ZIP': own, 'IDMD.ZIP': interactive });
    const result = await read(file('ed.zip', download), file('service.zip', service));
    expect(result).toMatchObject({ kind: 'ok', release: 'D01B' });
    if (result.kind === 'ok')
      expect(result.ignored).toContainEqual({
        name: 'ZZORDR_D.01B',
        source: 'ed.zip > IDMD.ZIP > ZZORDR_D.01B',
        reason: 'interactive',
      });
  });
});

describe('WP-917 AC1b ambiguous inputs give the choose result', () => {
  it('WP-917 AC1b two releases give a choice of release, and passing it reads', async () => {
    const files = [file('tr.zip', trZip()), file('zz.zip', zip99Z())];
    const result = await read(...files);
    expect(result).toMatchObject({ kind: 'choose', choice: 'release' });
    if (result.kind !== 'choose') return;
    expect(result.candidates.map((c) => c.release)).toEqual(['D.96A', 'D.99Z']);
    const chosen = await readWith({ choices: { release: 'D.99Z' } }, ...files);
    expect(chosen).toMatchObject({ kind: 'ok', release: 'D99Z' });
    if (chosen.kind === 'ok')
      expect(chosen.ignored).toContainEqual(expect.objectContaining({ reason: 'other-release' }));
  });

  it('WP-917 AC1b two candidates for one role give a choice, and passing it reads', async () => {
    const members = fixtureMembers('D96A');
    const other = fixtureMembers('D96A', (name, text) =>
      name === 'TRSD.96A' ? `${text}\n` : text,
    );
    const files = [
      file('tr.zip', zip(members)),
      file('more.zip', zip({ 'TRSD.96A': other['TRSD.96A'] as Uint8Array })),
    ];
    const result = await read(...files);
    expect(result).toMatchObject({ kind: 'choose', choice: 'segments' });
    if (result.kind !== 'choose') return;
    expect(result.candidates.map((c) => c.source)).toEqual([
      'tr.zip > TRSD.96A',
      'more.zip > TRSD.96A',
    ]);
    const chosen = await readWith(
      { choices: { members: { segments: 'more.zip > TRSD.96A' } } },
      ...files,
    );
    expect(chosen).toMatchObject({ kind: 'ok', release: 'D96A' });
  });

  it('WP-917 AC1b two members whose names differ only in case are two candidates', async () => {
    const members = fixtureMembers('D96A');
    const result = await read(file('tr.zip', zip({ ...members, 'trsd.96a': cp437('other') })));
    expect(result).toMatchObject({ kind: 'choose', choice: 'segments' });
  });

  it('WP-917 AC1b the same member twice with equal bytes is read once', async () => {
    const members = fixtureMembers('D96A');
    const result = await read(
      file('tr.zip', zip(members)),
      file('again.zip', zip({ 'TRSD.96A': members['TRSD.96A'] as Uint8Array })),
    );
    expect(result.kind).toBe('ok');
  });

  it('WP-917 AC1b two different message files of one name are refused, not chosen', async () => {
    const members = fixtureMembers('D96A');
    const result = await read(
      file('tr.zip', zip(members)),
      file('more.zip', zip({ 'ZZMINI_D.96A': cp437('another invented text') })),
    );
    expectRefused(result, 'duplicate-name');
  });

  it('WP-917 AC1b a choice that names no member is refused', async () => {
    const result = await readWith(
      { choices: { members: { segments: 'nowhere.zip > TRSD.96A' } } },
      file('tr.zip', trZip()),
    );
    expectRefused(result, 'choice-not-found');
  });

  it('WP-917 AC1b no reader module imports RELEASES or names a release, archive or member', () => {
    const folder = resolve(process.cwd(), 'src/lib/grammars/edifact');
    const known = Object.entries(RELEASES).flatMap(([id, release]) => [
      id,
      id.slice(1),
      `${id[0]}.${id.slice(1)}`,
      ...(release.sources ?? []).map((s) => s.name),
      ...release.downloads.map((d) => d.name),
    ]);
    const memberName = /\b(?:TR|ED|ID)(?:SD|CD|ED|MD)\b|D422|UNSL|UNCL|[A-Z]{6}_[A-Z]\.\d{2}[A-Z]/;
    const files = readdirSync(folder).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(5);
    for (const name of files) {
      const source = readFileSync(resolve(folder, name), 'utf8');
      expect(source, name).not.toMatch(/\bRELEASES\b/);
      expect(source, name).not.toMatch(memberName);
      for (const word of known)
        expect(source.toUpperCase(), `${name}: ${word}`).not.toContain(word);
    }
  });
});

describe('WP-917 entry names (deliverable 2, WP-915 review)', () => {
  it('WP-917 REQ-CON-003 backslash folders and lower case still find the member', async () => {
    expect(normaliseEntryName('DIR\\sub\\edsd.01b')).toEqual({
      kind: 'member',
      path: 'DIR/sub/edsd.01b',
      key: 'EDSD.01B',
    });
    const members = fixtureMembers('D96A');
    const renamed = Object.fromEntries(
      Object.entries(members).map(([n, b]) => [`dir\\${n.toLowerCase()}`, b]),
    );
    expect(await read(file('tr.zip', zip(renamed)))).toMatchObject({
      kind: 'ok',
      release: 'D96A',
    });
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
});

describe('WP-917 AC2 a self-extracting .EXE is read as data, never run', () => {
  it('WP-917 AC2 an .EXE member holding zip data is read', async () => {
    const result = await read(file('outer.zip', zip({ 'DIR.EXE': exe(trZip()) })));
    expect(result).toMatchObject({ kind: 'ok', release: 'D96A' });
  });

  it('WP-917 AC2 a picked .exe holding zip data is read', async () => {
    expect(await read(file('dir.exe', exe(trZip())))).toMatchObject({ kind: 'ok' });
  });

  it('WP-917 AC2 an .EXE with no zip data is refused, saying to extract it with a trusted tool', async () => {
    const message = expectRefused(
      await read(file('outer.zip', zip({ 'DIR.EXE': exe() }))),
      'exe-without-zip',
    );
    expect(message).toContain('outer.zip > DIR.EXE');
    expect(message).toContain('Extract it with a trusted tool on your computer');
    expectRefused(await read(file('dir.exe', exe())), 'exe-without-zip');
  });

  it('WP-917 AC2 Q-1138 the download’s PKUNZIP.EXE is passed over unread', async () => {
    const members = fixtureMembers('D96A');
    const result = await read(
      file('tr.zip', zip({ ...nested(members, archiveOf), 'PKUNZIP.EXE': exe() })),
    );
    expect(result).toMatchObject({
      kind: 'ok',
      ignored: [{ name: 'PKUNZIP.EXE', source: 'tr.zip > PKUNZIP.EXE', reason: 'program' }],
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

  it('WP-917 AC3 REQ-CON-003 a ratio bomb is refused from its declared sizes', async () => {
    const bomb = zip({ 'TRSD.96A': new Uint8Array(4 * MIB) });
    expect(expectRefused(await read(file('bomb.zip', bomb)), 'ratio')).toMatch(/zip bomb/);
  });

  it('WP-917 AC3 an entry that lies about its size stops at the declared size', async () => {
    const big = zip({ 'TRSD.96A': new Uint8Array(512 * 1024).fill(32) });
    const lying = patchEntry(big, 0, { size: 1000 });
    expect(expectRefused(await read(file('lie.zip', lying)), 'corrupt')).toMatch(
      /more than its declared 1000/,
    );
    const short = patchEntry(zip({ 'TRSD.96A': cp437('abc') }), 0, { size: 10 });
    expect(expectRefused(await read(file('short.zip', short)), 'corrupt')).toMatch(/fewer bytes/);
  });

  it('WP-917 AC3 too many entries is refused before the central directory is read', async () => {
    const many = patchEntryCount(zip({ 'TRSD.96A': cp437('a') }), MAX_ENTRIES + 1);
    expectRefused(await read(file('many.zip', many)), 'entries');
  });

  it('WP-917 AC3 nesting deeper than the limit is refused before the inner zip is inflated', async () => {
    let archive = zip(fixtureMembers('D96A'));
    for (let i = 0; i < MAX_NESTING_DEPTH; i++) archive = zip({ [`LEVEL${i}.ZIP`]: archive });
    // LEVEL0.ZIP is one level too deep. Its compressed bytes are damaged, so inflating it would
    // refuse as corrupt: a depth refusal proves it was refused before it was inflated.
    let damaged = zip({ 'LEVEL0.ZIP': zip(fixtureMembers('D96A')) });
    const data = 30 + 'LEVEL0.ZIP'.length;
    damaged.fill(0xff, data, data + 64);
    for (let i = 1; i < MAX_NESTING_DEPTH; i++) damaged = zip({ [`LEVEL${i}.ZIP`]: damaged });
    expect(expectRefused(await read(file('deep.zip', damaged)), 'depth')).toMatch(/LEVEL0\.ZIP/);
    expectRefused(
      await readWith({ limits: { ...DEFAULT_LIMITS, depth: 4 } }, file('deep.zip', damaged)),
      'corrupt',
    );
    const deeper = await readWith(
      { limits: { ...DEFAULT_LIMITS, depth: 4 } },
      file('ok.zip', archive),
    );
    expect(deeper.kind).toBe('ok');
  });

  it('WP-917 AC3 REQ-CON-003 a `../` name is ignored, never unpacked, and reported', async () => {
    const members = fixtureMembers('D96A');
    const archive = zip({ ...members, '../TRSD.96A': cp437('x') });
    expect(await read(file('tr.zip', archive))).toMatchObject({
      kind: 'ok',
      ignored: [{ name: '../TRSD.96A', source: 'tr.zip > ../TRSD.96A', reason: 'unsafe-name' }],
    });
  });

  it('WP-917 AC3 an entry over the per-entry limit is refused', async () => {
    const big = patchEntry(zip({ 'TRSD.96A': cp437('a') }), 0, {
      size: MAX_ENTRY_BYTES + 1,
      compressedSize: MAX_ENTRY_BYTES + 1,
    });
    expectRefused(await read(file('big.zip', big)), 'entry-bytes');
  });

  it('WP-917 AC3 declared sizes over the total are refused before any entry is inflated', async () => {
    const each = 60 * MIB;
    const names = [1, 2, 3, 4, 5].map((i) => `UNCL-${i}.96A`);
    let archive = zip(Object.fromEntries(names.map((n) => [n, cp437('a')])));
    for (let i = 0; i < 5; i++)
      archive = patchEntry(archive, i, { size: each, compressedSize: each });
    expect(expectRefused(await read(file('total.zip', archive)), 'total-bytes')).toMatch(/256 MiB/);
  });

  it('WP-917 AC3 a picked file over the per-entry limit is refused', async () => {
    const result = await readWith(
      { limits: { ...DEFAULT_LIMITS, entryBytes: 1024 } },
      file('x.zip', new Uint8Array(2048)),
    );
    expectRefused(result, 'entry-bytes');
  });
});

describe('WP-917 AC5b checksums are reported, never refused', () => {
  it('WP-917 AC5b a file that differs from the published checksum is reported and read', async () => {
    // The invented TRSD.ZIP cannot match the published one, so it differs; the read goes on.
    const result = await read(file('tr.zip', trZip()));
    expect(result).toMatchObject({ kind: 'ok', release: 'D96A', checksums: { known: true } });
    if (result.kind !== 'ok') return;
    const trsd = result.checksums.files.find((f) => f.name === 'TRSD.ZIP');
    expect(trsd).toMatchObject({ status: 'differs' });
    expect(trsd?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.checksums.files).toContainEqual(
      expect.objectContaining({ name: 'tr.zip', status: 'unknown' }),
    );
  });
});

describe('WP-917 archives the reader does not support', () => {
  const one = () => zip({ 'TRSD.96A': cp437('some text') });

  it('WP-917 a file that is not a zip, or of another kind, is refused', async () => {
    expectRefused(await read(file('x.zip', cp437('not a zip at all, sorry'))), 'not-a-zip');
    expectRefused(await read(file('notes.pdf', cp437('%PDF'))), 'not-a-zip');
  });

  it('WP-917 encrypted, unknown-method and stored-with-wrong-size entries are refused', async () => {
    expectRefused(await read(file('e.zip', patchEntry(one(), 0, { flags: 1 }))), 'unsupported');
    expectRefused(await read(file('m.zip', patchEntry(one(), 0, { method: 12 }))), 'unsupported');
    const stored = patchEntry(one(), 0, { method: 0 });
    expectRefused(await read(file('s.zip', stored)), 'corrupt');
  });

  it('WP-917 zip64 markers and damaged directories are refused', async () => {
    expectRefused(await read(file('z.zip', patchEntryCount(one(), 0xffff))), 'unsupported');
    const damaged = one();
    const cd = damaged.length - 22 - (46 + 'TRSD.96A'.length);
    damaged[cd] = 0;
    expectRefused(await read(file('d.zip', damaged)), 'corrupt');
  });

  it('WP-917 data that is not deflate is refused as corrupt', async () => {
    const archive = one();
    archive.fill(0xff, 30 + 'TRSD.96A'.length, 34 + 'TRSD.96A'.length);
    expectRefused(await read(file('bad.zip', archive)), 'corrupt');
  });

  it('WP-917 WP-920 unpack keeps only what discovery could use, and archives', () => {
    const { members } = unpack([
      file('a.zip', zip({ 'X.PDF': cp437('pdf'), 'TRSD.96A': cp437('y'), 'IDSD.96A': cp437('z') })),
    ]);
    expect(members.map((m) => m.name)).toEqual(['TRSD.96A']);
  });
});
