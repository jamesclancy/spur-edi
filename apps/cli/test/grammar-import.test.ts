import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importX12Definition, validateGrammarSchema } from '@spur/grammar';
import { afterAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { GRAMMAR_USAGE, TEMPLATE_MAX_BYTES } from '../src/grammar/command.ts';
import { jsonErrorAt, lineAtPosition, lineOf } from '../src/grammar/locate.ts';
import { type FileOps, nodeFileOps, writeAll } from '../src/grammar/write.ts';
import { toYaml } from '../src/grammar/yaml.ts';
import { type CliIo, runCli, USAGE } from '../src/main.ts';

// WP-824: `spur grammar import-x12` on the invented template fixtures of WP-114 (ADR-012, Q-007).
// Every transaction set, segment and code here is invented and starts with Z.

const FIXTURES = new URL('../../../packages/test-fixtures/x12-templates/', import.meta.url);
const dir = mkdtempSync(join(tmpdir(), 'spur-cli-wp824-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const fixtureNames = (prefix: string): string[] =>
  readdirSync(FIXTURES)
    .filter((name) => name.startsWith(prefix))
    .sort();
const fixturePath = (name: string): string => new URL(`${name}/input.json`, FIXTURES).pathname;
const fixtureJson = (name: string): unknown => JSON.parse(readFileSync(fixturePath(name), 'utf8'));

let counter = 0;
/** A fresh empty folder under the test folder. */
function folder(): string {
  counter += 1;
  const path = join(dir, `case-${counter}`);
  mkdirSync(path);
  return path;
}

async function run(argv: string[], cwd = dir, fileOps?: FileOps) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), cwd };
  if (fileOps !== undefined) io.fileOps = fileOps;
  const code = await runCli(argv, io);
  return { code, out: out.join(''), err: err.join('') };
}

/** A small valid template with one invented segment. */
const unit = (change?: (t: Record<string, unknown>) => void): string => {
  const t: Record<string, unknown> = {
    templateVersion: 1,
    transactionSet: 'ZZ5',
    messageType: 'ZZ_DEMO_UNIT',
    version: 1,
    x12Version: '00501',
    structure: [{ segment: 'ZAA', min: 1, max: 1 }],
    segments: { ZAA: { elements: [{ id: 'ZAA01', type: 'AN', max: 10 }] } },
  };
  change?.(t);
  return `${JSON.stringify(t, null, 2)}\n`;
};

describe('WP-824 AC1 REQ-GRM-020 imports each invented template fixture', () => {
  for (const name of fixtureNames('valid-')) {
    it(`AC1 REQ-GRM-020 ${name} writes YAML that validateGrammarSchema accepts and equals the library output`, async () => {
      const out = folder();
      const result = await run([
        'grammar',
        'import-x12',
        fixturePath(name),
        '--out',
        join(out, 'grammar.yaml'),
      ]);
      expect(result.err).toBe('');
      expect(result.code).toBe(0);
      const expected = importX12Definition(fixtureJson(name));
      const written = parseYaml(readFileSync(join(out, 'grammar.yaml'), 'utf8')) as unknown;
      expect(validateGrammarSchema(structuredClone(written))).toEqual(expected.grammar);
      expect(written).toEqual(expected.grammar);
      expect(result.out).toContain(
        `x12/${expected.grammar.messageType}@${expected.grammar.version}`,
      );
      const codes = join(out, 'codes');
      if (expected.codeLists.length === 0) {
        expect(existsSync(codes)).toBe(false);
      } else {
        expect(readdirSync(codes).sort()).toEqual(
          expected.codeLists.map((list) => `${list.code}.json`).sort(),
        );
        for (const list of expected.codeLists) {
          expect(JSON.parse(readFileSync(join(codes, `${list.code}.json`), 'utf8'))).toEqual(list);
        }
      }
      expect(readdirSync(out).filter((f) => f.endsWith('.partial'))).toEqual([]);
    });
  }

  it('AC1 REQ-GRM-020 resolves the template and --out against the working folder', async () => {
    const cwd = folder();
    writeFileSync(join(cwd, 'unit.json'), unit());
    const result = await run(['grammar', 'import-x12', 'unit.json', '--out', 'unit.yaml'], cwd);
    expect(result.code).toBe(0);
    expect(parseYaml(readFileSync(join(cwd, 'unit.yaml'), 'utf8'))).toEqual(
      importX12Definition(JSON.parse(unit())).grammar,
    );
  });

  it('AC1 REQ-GRM-020 --json prints the written files as JSON', async () => {
    const out = folder();
    const result = await run([
      'grammar',
      'import-x12',
      fixturePath('valid-code-lists'),
      '--out',
      join(out, 'g.yaml'),
      '--json',
    ]);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as Record<string, unknown>;
    expect(report.ok).toBe(true);
    expect(report.out).toBe(join(out, 'g.yaml'));
    expect(report.grammar).toMatch(/^x12\/ZZ_DEMO_INVOICE@2$/);
    expect((report.codeLists as string[]).length).toBeGreaterThan(0);
  });
});

describe('WP-824 AC2 a bad template exits 1 with row, field and message', () => {
  it('AC2 REQ-GRM-020 prints each problem with its row, field and message', async () => {
    const out = folder();
    const result = await run([
      'grammar',
      'import-x12',
      fixturePath('invalid-undefined-segment'),
      '--out',
      join(out, 'g.yaml'),
    ]);
    expect(result.code).toBe(1);
    expect(existsSync(join(out, 'g.yaml'))).toBe(false);
    expect(result.out).toContain(
      'row 10, field /structure/1/segment: names segment "ZQQ", which segments does not define',
    );
    expect(result.out).toContain(
      'row 15, field /segments/za: segment id "za" must be 2 or 3 upper-case letters or digits',
    );
    expect(result.out).toContain('4 problems');
  });

  it('AC2 REQ-GRM-020 --json prints the same problems as JSON', async () => {
    const result = await run([
      'grammar',
      'import-x12',
      fixturePath('invalid-undefined-segment'),
      '--out',
      join(folder(), 'g.yaml'),
      '--json',
    ]);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.out) as { ok: boolean; problems: unknown[] };
    expect(report.ok).toBe(false);
    expect(report.problems).toContainEqual({
      row: 10,
      field: '/structure/1/segment',
      message: 'names segment "ZQQ", which segments does not define',
      keyword: 'segmentExists',
    });
    expect(report.problems).toHaveLength(4);
  });

  for (const name of fixtureNames('invalid-')) {
    it(`AC2 REQ-GRM-020 ${name} lists the library's problems, each with a row`, async () => {
      const expected = JSON.parse(
        readFileSync(new URL(`${name}/expected-issues.json`, FIXTURES), 'utf8'),
      ) as { path: string; message: string }[];
      const result = await run([
        'grammar',
        'import-x12',
        fixturePath(name),
        '--out',
        join(folder(), 'g.yaml'),
        '--json',
      ]);
      expect(result.code).toBe(1);
      const report = JSON.parse(result.out) as {
        problems: { row: number; field: string; message: string }[];
      };
      expect(report.problems.map((p) => [p.field, p.message])).toEqual(
        expected.map((i) => [i.path, i.message]),
      );
      for (const p of report.problems) expect(p.row).toBeGreaterThanOrEqual(1);
    });
  }

  it('AC2 REQ-GRM-020 a missing property points at the row of its nearest parent', async () => {
    const cwd = folder();
    writeFileSync(
      join(cwd, 't.json'),
      unit((t) => delete t.messageType),
    );
    const result = await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml', '--json'], cwd);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.out) as { problems: { row: number; field: string }[] };
    expect(report.problems).toContainEqual(
      expect.objectContaining({ row: 1, field: '/messageType' }),
    );
  });

  it('AC2 REQ-GRM-020 REQ-CON-003 a file that is not JSON is one problem with its row', async () => {
    const cwd = folder();
    writeFileSync(join(cwd, 't.json'), '{\n  "templateVersion": 1,\n  oops\n}\n');
    const text = await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml'], cwd);
    expect(text.code).toBe(1);
    expect(text.out).toMatch(/^row 3, field : /m);
    const json = await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml', '--json'], cwd);
    const report = JSON.parse(json.out) as { problems: { row: number; keyword: string }[] };
    expect(report.problems).toEqual([expect.objectContaining({ row: 3, keyword: 'json' })]);
    expect(existsSync(join(cwd, 'g.yaml'))).toBe(false);
  });

  it('AC2 REQ-GRM-020 escapes control characters from the template in printed problems', async () => {
    const cwd = folder();
    writeFileSync(
      join(cwd, 't.json'),
      unit((t) => {
        t.segments = { 'Z\u001b[31m': { elements: [{ id: 'ZAA01', type: 'AN', max: 1 }] } };
      }),
    );
    const result = await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml'], cwd);
    expect(result.code).toBe(1);
    expect(result.out).not.toContain('\u001b');
    expect(result.out).toContain('\\u001b');
  });

  it('AC2 REQ-GRM-020 a template nested too deeply reports maxDepth on row 1', async () => {
    const cwd = folder();
    writeFileSync(join(cwd, 't.json'), `${'['.repeat(200)}${']'.repeat(200)}`);
    const result = await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml', '--json'], cwd);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.out) as { problems: { row: number; keyword: string }[] };
    expect(report.problems).toEqual([expect.objectContaining({ row: 1, keyword: 'maxDepth' })]);
  });
});

describe('WP-824 AC3 --out is not overwritten without --force, and the write is atomic', () => {
  it('AC3 REQ-GRM-020 an existing --out exits 2 and keeps its content', async () => {
    const out = folder();
    writeFileSync(join(out, 'g.yaml'), 'keep me');
    const result = await run([
      'grammar',
      'import-x12',
      fixturePath('valid-minimal'),
      '--out',
      join(out, 'g.yaml'),
    ]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('exists; give --force to overwrite it');
    expect(readFileSync(join(out, 'g.yaml'), 'utf8')).toBe('keep me');
  });

  it('AC3 REQ-GRM-020 an existing code list file exits 2 and nothing is written', async () => {
    const out = folder();
    const { codeLists } = importX12Definition(fixtureJson('valid-code-lists'));
    mkdirSync(join(out, 'codes'));
    const first = codeLists[0]?.code as string;
    writeFileSync(join(out, 'codes', `${first}.json`), 'keep me');
    const result = await run([
      'grammar',
      'import-x12',
      fixturePath('valid-code-lists'),
      '--out',
      join(out, 'g.yaml'),
    ]);
    expect(result.code).toBe(2);
    expect(result.err).toContain(`${first}.json exists`);
    expect(existsSync(join(out, 'g.yaml'))).toBe(false);
    expect(readdirSync(join(out, 'codes'))).toEqual([`${first}.json`]);
  });

  it('AC3 REQ-GRM-020 --force overwrites --out and its code lists', async () => {
    const out = folder();
    writeFileSync(join(out, 'g.yaml'), 'old');
    const argv = ['grammar', 'import-x12', fixturePath('valid-code-lists'), '--out'];
    expect((await run([...argv, join(out, 'g.yaml'), '--force'])).code).toBe(0);
    expect((await run([...argv, join(out, 'g.yaml'), '--force'])).code).toBe(0);
    expect(parseYaml(readFileSync(join(out, 'g.yaml'), 'utf8'))).toEqual(
      importX12Definition(fixtureJson('valid-code-lists')).grammar,
    );
    expect(readdirSync(out).filter((f) => f.endsWith('.partial'))).toEqual([]);
  });

  it('AC3 REQ-GRM-020 a failed rename leaves no temporary file behind', async () => {
    const out = folder();
    mkdirSync(join(out, 'g.yaml'));
    writeFileSync(join(out, 'g.yaml', 'inside'), 'x');
    const result = await run([
      'grammar',
      'import-x12',
      fixturePath('valid-minimal'),
      '--out',
      join(out, 'g.yaml'),
      '--force',
    ]);
    expect(result.code).toBe(2);
    expect(readdirSync(out)).toEqual(['g.yaml']);
    expect(readdirSync(join(out, 'g.yaml'))).toEqual(['inside']);
  });
});

/** Real file operations that record each call and can fail one of them. */
function recording(fail?: (op: string, path: string) => boolean) {
  const calls: [string, string][] = [];
  const step =
    <A extends unknown[]>(op: string, real: (path: string, ...rest: A) => Promise<void>) =>
    async (path: string, ...rest: A): Promise<void> => {
      const target = op === 'rename' ? (rest[0] as string) : path;
      calls.push([op, target]);
      if (fail?.(op, target)) {
        throw Object.assign(new Error(`${op} refused`), { code: 'EACCES' });
      }
      await real(path, ...rest);
    };
  const ops: FileOps = {
    exists: nodeFileOps.exists,
    mkdir: step('mkdir', nodeFileOps.mkdir),
    writeFile: step('writeFile', nodeFileOps.writeFile),
    rename: step('rename', nodeFileOps.rename),
    remove: step('remove', nodeFileOps.remove),
    removeDir: step('removeDir', nodeFileOps.removeDir),
  };
  return { ops, calls };
}

describe('WP-824 AC3 Q-1082 all files are written through temporary files, or none is', () => {
  const importArgs = (out: string, ...more: string[]) => [
    'grammar',
    'import-x12',
    fixturePath('valid-code-lists'),
    '--out',
    join(out, 'g.yaml'),
    ...more,
  ];
  const codeCount = importX12Definition(fixtureJson('valid-code-lists')).codeLists.length;

  it('AC3 REQ-GRM-020 writes only temporary files, then renames each into place', async () => {
    const out = folder();
    const { ops, calls } = recording();
    expect((await run(importArgs(out), dir, ops)).code).toBe(0);
    const writes = calls.filter(([op]) => op === 'writeFile').map(([, path]) => path);
    const renames = calls.filter(([op]) => op === 'rename').map(([, path]) => path);
    expect(writes).toHaveLength(codeCount + 1);
    for (const path of writes) expect(path).toMatch(/\.[0-9a-f]{12}\.partial$/);
    expect(renames.sort()).toEqual(
      writes.map((w) => w.replace(/\.[0-9a-f]{12}\.partial$/, '')).sort(),
    );
    // Every temporary file is complete before the first rename.
    const firstRename = calls.findIndex(([op]) => op === 'rename');
    expect(calls.slice(firstRename).some(([op]) => op === 'writeFile')).toBe(false);
  });

  it('AC3 Q-1082 renames the code lists into place before the grammar', async () => {
    const out = folder();
    const { ops, calls } = recording();
    expect((await run(importArgs(out), dir, ops)).code).toBe(0);
    const renames = calls.filter(([op]) => op === 'rename').map(([, path]) => path);
    expect(renames.at(-1)).toBe(join(out, 'g.yaml'));
    expect(renames.slice(0, -1).every((p) => p.startsWith(join(out, 'codes')))).toBe(true);
  });

  it('AC3 REQ-GRM-020 a failed grammar rename keeps the old --out and leaves no new file', async () => {
    const out = folder();
    writeFileSync(join(out, 'g.yaml'), 'keep me');
    const { ops } = recording((op, path) => op === 'rename' && path === join(out, 'g.yaml'));
    const result = await run(importArgs(out, '--force'), dir, ops);
    expect(result.code).toBe(2);
    expect(result.err).toBe(`spur grammar: cannot write ${join(out, 'g.yaml')}: EACCES\n`);
    expect(readFileSync(join(out, 'g.yaml'), 'utf8')).toBe('keep me');
    expect(readdirSync(out)).toEqual(['g.yaml']);
  });

  it('AC3 Q-1082 a failed code list write leaves no grammar and no code list', async () => {
    const out = folder();
    const { ops } = recording(
      (op, path) => op === 'writeFile' && path.includes('zz_demo_line_kind'),
    );
    expect((await run(importArgs(out), dir, ops)).code).toBe(2);
    expect(readdirSync(out)).toEqual([]);
  });

  it('AC3 REQ-GRM-020 --out on an existing folder with --force removes the code lists it wrote', async () => {
    const out = folder();
    mkdirSync(join(out, 'g.yaml'));
    const result = await run(importArgs(out, '--force'));
    expect(result.code).toBe(2);
    expect(result.err).toContain(`cannot write ${join(out, 'g.yaml')}`);
    expect(readdirSync(out)).toEqual(['g.yaml']);
    rmSync(join(out, 'g.yaml'), { recursive: true });
    // Nothing is left that would make a retry without --force fail.
    expect((await run(importArgs(out))).code).toBe(0);
  });

  it('AC3 REQ-GRM-020 a later failure never removes a code list that existed before', async () => {
    const out = folder();
    mkdirSync(join(out, 'codes'));
    writeFileSync(join(out, 'codes', 'zz_demo_line_kind.json'), 'old');
    mkdirSync(join(out, 'g.yaml'));
    expect((await run(importArgs(out, '--force'))).code).toBe(2);
    expect(readdirSync(join(out, 'codes'))).toEqual(['zz_demo_line_kind.json']);
  });

  it('AC3 REQ-GRM-020 a folder that cannot be made exits 2 with cannot write', async () => {
    const out = folder();
    const { ops } = recording((op) => op === 'mkdir');
    const result = await run(importArgs(out), dir, ops);
    expect(result.code).toBe(2);
    expect(result.err).toBe(`spur grammar: cannot write ${join(out, 'codes')}: EACCES\n`);
    expect(readdirSync(out)).toEqual([]);
  });

  it('AC3 REQ-GRM-020 makes missing parent folders of --out, and removes them on failure', async () => {
    const out = folder();
    const nested = join(out, 'a', 'b');
    const argv = ['grammar', 'import-x12', fixturePath('valid-minimal'), '--out'];
    const { ops } = recording((op) => op === 'rename');
    expect((await run([...argv, join(nested, 'g.yaml')], dir, ops)).code).toBe(2);
    expect(readdirSync(out)).toEqual([]);
    expect((await run([...argv, join(nested, 'g.yaml')])).code).toBe(0);
    expect(readdirSync(nested)).toEqual(['g.yaml']);
  });

  it('AC3 writeAll ignores cleanup failures and reports the first error', async () => {
    const out = folder();
    const { ops } = recording((op) => op === 'rename' || op === 'remove');
    await expect(writeAll([{ path: join(out, 'x.json'), text: '{}' }], ops)).rejects.toThrow(
      `cannot write ${join(out, 'x.json')}: EACCES`,
    );
  });
});

describe('WP-824 AC4 missing arguments exit 2 with usage', () => {
  const cases: [string, string[]][] = [
    ['no command', ['grammar']],
    ['no template', ['grammar', 'import-x12', '--out', 'g.yaml']],
    ['no --out', ['grammar', 'import-x12', 'unit.json']],
    ['two templates', ['grammar', 'import-x12', 'a.json', 'b.json', '--out', 'g.yaml']],
    ['an unknown option', ['grammar', 'import-x12', 'a.json', '--out', 'g.yaml', '--nope']],
    ['an unknown command', ['grammar', 'export']],
  ];
  for (const [what, argv] of cases) {
    it(`AC4 REQ-GRM-020 ${what} exits 2 with usage`, async () => {
      const result = await run(argv);
      expect(result.code).toBe(2);
      expect(result.err).toContain(GRAMMAR_USAGE);
      expect(result.out).toBe('');
    });
  }

  it('AC4 REQ-GRM-020 spur grammar --help and import-x12 --help print usage and exit 0', async () => {
    for (const argv of [
      ['grammar', '--help'],
      ['grammar', '-h'],
      ['grammar', 'import-x12', '--help'],
    ]) {
      const result = await run(argv);
      expect(result.code).toBe(0);
      expect(result.out).toBe(GRAMMAR_USAGE);
    }
  });

  it('AC4 REQ-GRM-020 the top-level usage names spur grammar', () => {
    expect(USAGE).toContain('spur grammar import-x12');
  });

  it('AC4 REQ-GRM-020 a template that cannot be read exits 2', async () => {
    const result = await run([
      'grammar',
      'import-x12',
      join(dir, 'missing.json'),
      '--out',
      'g.yaml',
    ]);
    expect(result.code).toBe(2);
    expect(result.err).toContain('cannot read');
  });

  it('AC4 REQ-GRM-020 REQ-CON-003 a template over the size limit exits 2 unread', async () => {
    const cwd = folder();
    writeFileSync(join(cwd, 'big.json'), Buffer.alloc(TEMPLATE_MAX_BYTES + 1, 0x20));
    const result = await run(['grammar', 'import-x12', 'big.json', '--out', 'g.yaml'], cwd);
    expect(result.code).toBe(2);
    expect(result.err).toContain('larger than');
  });

  it('AC4 REQ-GRM-020 REQ-CON-003 a FIFO is refused without blocking', async () => {
    const cwd = folder();
    execFileSync('mkfifo', [join(cwd, 't.json')]);
    const result = await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml'], cwd);
    expect(result.code).toBe(2);
    expect(result.err).toContain('not a file');
  });

  it('AC4 REQ-GRM-020 REQ-CON-003 a template of exactly the size limit is read', async () => {
    const cwd = folder();
    const text = unit();
    writeFileSync(
      join(cwd, 't.json'),
      text + ' '.repeat(TEMPLATE_MAX_BYTES - Buffer.byteLength(text)),
    );
    expect((await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml'], cwd)).code).toBe(0);
  });

  it('AC4 REQ-GRM-020 SPEC-Q-1080 a CSV template exits 2: only the JSON template is supported', async () => {
    const cwd = folder();
    writeFileSync(join(cwd, 't.csv'), 'segment,element\nZAA,ZAA01\n');
    const result = await run(['grammar', 'import-x12', 't.csv', '--out', 'g.yaml'], cwd);
    expect(result.code).toBe(2);
    expect(result.err).toContain('JSON template');
  });
});

describe('WP-824 AC5 helpers on invented data only (ADR-012, Q-007)', () => {
  it('AC5 the YAML writer quotes strings and keys that YAML would read as other types', () => {
    const value = {
      plain: 'ZZ',
      'needs quote': 'yes',
      yes: null,
      list: [1, true, { a: 'x', b: [] }, [], {}],
      empty: {},
      text: 'line\nbreak',
    };
    const text = toYaml(value);
    expect(parseYaml(text)).toEqual(value);
    expect(text).toContain('"yes": null');
    expect(toYaml([])).toBe('[]\n');
    expect(toYaml('ZZ')).toBe('"ZZ"\n');
  });

  it('AC5 REQ-GRM-020 a -0 in the template round-trips through the YAML', async () => {
    expect(toYaml(-0)).toBe('-0\n');
    const cwd = folder();
    writeFileSync(join(cwd, 't.json'), unit().replace('"min": 1', '"min": -0'));
    expect(readFileSync(join(cwd, 't.json'), 'utf8')).toContain('-0');
    expect((await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml'], cwd)).code).toBe(0);
    const grammar = parseYaml(readFileSync(join(cwd, 'g.yaml'), 'utf8')) as {
      structure: { children: { children: { min: number }[] }[] }[];
    };
    expect(Object.is(grammar.structure[1]?.children[1]?.children[1]?.min, -0)).toBe(true);
  });

  it('AC2 REQ-GRM-020 --json escapes C1 control characters and still parses', async () => {
    const cwd = folder();
    writeFileSync(
      join(cwd, 't.json'),
      unit((t) => {
        t.segments = { 'Z\u0085': { elements: [{ id: 'ZAA01', type: 'AN', max: 1 }] } };
      }),
    );
    const result = await run(['grammar', 'import-x12', 't.json', '--out', 'g.yaml', '--json'], cwd);
    expect(result.code).toBe(1);
    expect(result.out).not.toContain('\u0085');
    expect(result.out).toContain('\\u0085');
    const report = JSON.parse(result.out) as { problems: { field: string }[] };
    expect(report.problems.map((p) => p.field)).toContain('/segments/Z\u0085');
  });

  it('AC5 lineOf finds keys, array items and the nearest parent of a missing pointer', () => {
    const text = '{\n  "a": [\n    1,\n    {"b~/c": 2}\n  ],\n  "d": "e"\n}';
    expect(lineOf(text, '')).toBe(1);
    expect(lineOf(text, '/a')).toBe(2);
    expect(lineOf(text, '/a/1')).toBe(4);
    expect(lineOf(text, '/a/1/b~0~1c')).toBe(4);
    expect(lineOf(text, '/d')).toBe(6);
    expect(lineOf(text, '/a/7/x')).toBe(2);
    expect(lineOf(text, '/zz')).toBe(1);
  });

  it('AC5 REQ-CON-003 jsonErrorAt finds the first syntax error, or -1 for valid JSON', () => {
    const valid = ['{}', '[]', ' {"a": [1, -2.5e3, true, false, null, "x\\u00e9\\n"]} ', '"s"'];
    for (const text of valid) expect(jsonErrorAt(text)).toBe(-1);
    const invalid: [string, number][] = [
      ['', 0],
      ['[1,]', 3],
      ['{"a" 1}', 5],
      ['{"a":1', 6],
      ['{"a":1 "b"}', 7],
      ['{1:2}', 1],
      ['[1 2]', 3],
      ['"\\x"', 1],
      ['"a\nb"', 2],
      ['"open', 5],
      ['tru', 0],
      ['{} x', 3],
      ['['.repeat(100001), 100001],
    ];
    for (const [text, at] of invalid)
      expect([text.slice(0, 12), jsonErrorAt(text)]).toEqual([text.slice(0, 12), at]);
    expect(lineAtPosition('a\nb\nc', 4)).toBe(3);
    expect(lineAtPosition('abc', 1)).toBe(1);
  });

  it('AC1 REQ-GRM-020 prints where the grammar and its code lists went', async () => {
    const out = folder();
    const result = await run([
      'grammar',
      'import-x12',
      fixturePath('valid-code-lists'),
      '--out',
      join(out, 'g.yaml'),
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(
      /^grammar x12\/ZZ_DEMO_INVOICE@2 written to .*g\.yaml and \d+ code list\(s\) in codes\/\n$/,
    );
  });

  it('AC5 the fixtures name only invented transaction sets and Z segments', () => {
    for (const name of [...fixtureNames('valid-'), ...fixtureNames('invalid-')]) {
      const t = fixtureJson(name) as { transactionSet?: string; messageType?: string };
      expect(String(t.messageType)).toMatch(/^ZZ[ _]DEMO/);
      expect(String(t.transactionSet)).toMatch(/^ZZ/i);
    }
  });
});
