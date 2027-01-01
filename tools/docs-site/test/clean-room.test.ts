// WP-911 deliverable 2: the clean-room scan over the guide, the starter kit and the test fixtures
// of the EDIFACT directory import and the getting grammars guide (ADR-012, Q-1095, Q-1092).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import {
  CLEAN_ROOM_EXCEPTIONS,
  CLEAN_ROOM_ROOTS,
  formatFinding,
  inventedTransactionSetId,
  scanCleanRoom,
  scanText,
  X12_SAMPLE,
} from '../src/clean-room.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const SAMPLE = 'grammar: 1\neditype: x12\nsyntax:\n  transactionSetId: ZZ1\n';

/** A throwaway repository with the invented sample and the given files. */
function fakeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'docs-clean-room-'));
  temps.push(root);
  for (const [path, text] of Object.entries({ [X12_SAMPLE]: SAMPLE, ...files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const texts = (root: string, roots: string[]) =>
  scanCleanRoom(root, roots).findings.map((f) => `${f.file}:${f.line}: ${f.text}`);

describe('WP-911 AC3 the scan fails on each kind of forbidden content', () => {
  it('WP-911 AC3 ADR-012 an X12 ST segment with a transaction set id other than the invented one fails', () => {
    const root = fakeRepo({
      'guide/x12.md': '# X12\n\n```text\nST*ZZ9*0001~ZHD*A~SE*3*0001~\n```\n',
      'kit/grammar.yaml': 'syntax:\n  transactionSetId: ZZ9\n',
      'kit/ok.x12': 'GS*ZZ*A*B*20261221*1200*1*X*005010~ST*ZZ1*0001~SE*2*0001~\n',
      'kit/pipes.x12': 'ST|ZZ8|0001\n',
    });
    expect(texts(root, ['guide', 'kit'])).toEqual([
      'guide/x12.md:4: ST*ZZ9*',
      'kit/grammar.yaml:2: transactionSetId: ZZ9',
      'kit/pipes.x12:1: ST|ZZ8|',
    ]);
  });

  it('WP-911 AC3 the allowed transaction set id is read from the invented sample grammar', () => {
    expect(inventedTransactionSetId(REPO)).toBe('ZZ1');
    const root = fakeRepo({ [X12_SAMPLE]: SAMPLE.replace('ZZ1', 'ZZ7'), 'a.md': 'ST*ZZ1*1~\n' });
    expect(texts(root, ['a.md'])).toEqual(['a.md:1: ST*ZZ1*']);
    expect(() => inventedTransactionSetId(fakeRepo({ [X12_SAMPLE]: 'grammar: 1\n' }))).toThrow(
      /no syntax.transactionSetId/,
    );
  });

  it('WP-911 AC3 a host name outside RFC 2606 fails, in a URL, an email, a setting or bare', () => {
    const root = fakeRepo({
      'guide/hosts.md': [
        '# Hosts',
        'See https://partner-corp.com/edi and mail ops@acme-trading.net.',
        'Use sftp.example.com, https://api.example.com/x and files.test; `http://` alone is refused.',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder is the point
        '`spur://errors` is a resource name, and `${host}` a placeholder.',
      ].join('\n'),
      'kit/channels.json': '{ "host": "sftp.partner-corp.co.uk", "port": 22 }\n',
    });
    expect(texts(root, ['guide', 'kit'])).toEqual([
      'guide/hosts.md:2: partner-corp.com',
      'guide/hosts.md:2: acme-trading.net',
      'kit/channels.json:1: sftp.partner-corp.co.uk',
    ]);
  });

  it('WP-911 AC3 review a bare host with any country or generic top-level domain fails', () => {
    const root = fakeRepo({
      'kit/hosts.json': [
        '{ "host": "sftp.other.de" }',
        '{ "host": "edi.partner.fr", "mx": "mail.buyer.shop" }',
        '{ "host": "as2.acme.example", "backup": "files.test", "seed": "admin@spur.local" }',
      ].join('\n'),
      'kit/code.ts': 'const n = row.id + path.md + index.ts + item.length;\n',
    });
    expect(texts(root, ['kit'])).toEqual([
      'kit/hosts.json:1: sftp.other.de',
      'kit/hosts.json:2: edi.partner.fr',
      'kit/hosts.json:2: mail.buyer.shop',
      'kit/hosts.json:3: spur.local',
    ]);
  });

  it('WP-911 AC3 review a placeholder does not hide the real host after it', () => {
    const root = fakeRepo({
      'a.md': [
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder is the point
        'Call https://${tenant}.realcorp.com/api or {tenant}.other.de, not https://${tenant}.example.com.',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder is the point
        'A bare `${host}` or `postgres://${user}@${host}:5432` names no host.',
      ].join('\n'),
    });
    expect(texts(root, ['a.md'])).toEqual(['a.md:1: realcorp.com', 'a.md:1: other.de']);
  });

  it('WP-911 AC3 an address outside the documentation ranges fails; 192.0.2.0/24 and kin pass', () => {
    const root = fakeRepo({
      'a.md': 'Connect to 192.0.2.10, 198.51.100.7 or 203.0.113.9, never 8.8.4.4 or 10.1.2.3.\n',
    });
    expect(texts(root, ['a.md'])).toEqual(['a.md:1: 8.8.4.4', 'a.md:1: 10.1.2.3']);
  });

  it('WP-911 AC3 Q-1092 a release-status phrase fails', () => {
    const root = fakeRepo({
      'a.md': 'Spur is production-ready.\nv1.0 released today.\nIt is production ready and GA.\n',
    });
    expect(texts(root, ['a.md'])).toEqual([
      'a.md:1: production-ready',
      'a.md:2: released',
      'a.md:2: v1.0',
      'a.md:3: production ready',
      'a.md:3: GA',
    ]);
  });

  it('WP-911 AC3 each finding names its file, line, text and reason', () => {
    const [finding] = scanText('kit/a.x12', 'ok\nST*ZZ9*1~', 'ZZ1');
    expect(finding && formatFinding(finding)).toBe(
      'kit/a.x12:2: ST*ZZ9*: X12 ST segment with transaction set id "ZZ9"; only the invented "ZZ1" is allowed (ADR-012)',
    );
  });
});

describe('WP-911 deliverable 2 allowed exceptions live in one file, each with a reason', () => {
  it('WP-911 an exception allows its exact text, in its file or folder only', () => {
    const root = fakeRepo({
      'guide/a.md': 'Sign in as admin@spur.local.\n',
      'guide/sub/b.md': 'Blocked: 10.0.0.0/8.\n',
      'other/c.md': 'admin@spur.local and 10.0.0.0\n',
      [CLEAN_ROOM_EXCEPTIONS]: [
        'exceptions:',
        '  - text: spur.local',
        '    file: guide/a.md',
        '    reason: the seeded sign-in address',
        '  - text: 10.0.0.0',
        '    file: guide/',
        '    reason: a refused range',
      ].join('\n'),
    });
    const result = scanCleanRoom(root, ['guide', 'other']);
    expect(result.problems).toEqual([]);
    expect(result.findings.map((f) => `${f.file}: ${f.text}`)).toEqual([
      'other/c.md: spur.local',
      'other/c.md: 10.0.0.0',
    ]);
  });

  it('WP-911 an exception without a reason, or one that matches nothing, is a problem', () => {
    const noReason = fakeRepo({
      'a.md': 'fine\n',
      [CLEAN_ROOM_EXCEPTIONS]: 'exceptions:\n  - text: GA\n',
    });
    expect(scanCleanRoom(noReason, ['a.md']).problems).toEqual([
      expect.stringMatching(
        /^tools\/docs-site\/clean-room-exceptions\.yaml: exceptions\.0\.reason: /,
      ),
    ]);
    const unused = fakeRepo({
      'a.md': 'fine\n',
      [CLEAN_ROOM_EXCEPTIONS]: 'exceptions:\n  - text: GA\n    reason: old\n',
    });
    expect(scanCleanRoom(unused, ['a.md']).problems).toEqual([
      'tools/docs-site/clean-room-exceptions.yaml: exception "GA" matches nothing; remove it',
    ]);
  });

  it('WP-911 a scanned path that does not exist is a problem; binary files and node_modules are skipped', () => {
    const root = fakeRepo({
      'kit/logo.png': 'https://real-host.com',
      'kit/node_modules/x/a.md': 'https://real-host.com',
      'kit/a.md': 'fine\n',
    });
    const result = scanCleanRoom(root, ['kit', 'gone']);
    expect(result.files).toEqual(['kit/a.md']);
    expect(result.findings).toEqual([]);
    expect(result.problems).toEqual(['gone: scanned path does not exist']);
  });
});

describe('WP-911 AC3 the guide, the kit and the fixtures pass', () => {
  it('WP-911 AC3 G8 item 8 the clean-room scan passes on the repository', () => {
    const result = scanCleanRoom(REPO);
    expect(result.problems).toEqual([]);
    expect(result.findings.map(formatFinding)).toEqual([]);
  });

  it('WP-911 deliverable 2 the scan covers every guide page, the kit and the import fixtures', () => {
    const { files } = scanCleanRoom(REPO);
    const guidePages = (dir: string): string[] =>
      readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) =>
        e.isDirectory()
          ? guidePages(`${dir}/${e.name}`)
          : e.name.endsWith('.md')
            ? [`${dir}/${e.name}`]
            : [],
      );
    for (const page of guidePages('docs/guide')) expect(files).toContain(page);
    expect(files).toContain('packages/starter-kit/kit/partners.json');
    expect(files).toContain('packages/starter-kit/samples/x12-to-json/kit-north.x12');
    for (const root of CLEAN_ROOM_ROOTS.filter((r) => /\.[a-z]+$/.test(r))) {
      expect(files).toContain(root);
    }
  });
});

describe('WP-911 AC2 published guide pages carry no build notes', () => {
  /** Written pages only: the generated reference takes its text from the settings schemas. */
  const written = (dir: string): string[] =>
    readdirSync(join(REPO, dir), { withFileTypes: true }).flatMap((e) => {
      const path = `${dir}/${e.name}`;
      if (e.isDirectory()) return path === 'docs/guide/reference/channels' ? [] : written(path);
      return e.name.endsWith('.md') && !/^docs\/guide\/reference\/(?!index)/.test(path)
        ? [path]
        : [];
    });

  it('WP-911 AC2 no written page cites a requirement id, a spec section or a build phase', () => {
    const found = written('docs/guide').flatMap((page) =>
      readFileSync(join(REPO, page), 'utf8')
        .split('\n')
        .flatMap((line, i) =>
          [...line.matchAll(/\bREQ-[A-Z]+-\d+\b|\bsection \d+\b|\bP\d\b/g)].map(
            (m) => `${page}:${i + 1}: ${m[0]}`,
          ),
        ),
    );
    expect(found).toEqual([]);
  });
});
