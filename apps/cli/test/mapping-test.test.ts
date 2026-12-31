import { execFile } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SpurError } from '@spur/domain';
import { mappingTestReportSchema } from '@spur/script-runtime/test-bench';
import { afterAll, describe, expect, it } from 'vitest';
import { type CliIo, EXIT_FAILED, EXIT_OK, EXIT_USAGE, main, runCli, USAGE } from '../src/main.ts';
import { EDIFACT_PACKS_ENV, generatedPackRoots, packSource } from '../src/packs.ts';

// WP-205 AC10: `spur mapping test <dir>` on the fixture folders, in-process and as a child process.

const FIXTURES = fileURLToPath(
  new URL('../../../packages/test-fixtures/mappings/', import.meta.url),
);
const BIN = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const fixture = (name: string) => join(FIXTURES, name);

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** A copy of a fixture folder in a fresh temp folder, unique per call. */
function copyFixture(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'spur-cli-wp205-'));
  temps.push(dir);
  cpSync(fixture(name), dir, { recursive: true });
  return dir;
}

/**
 * The shared packs without any generated directory pack (Q-1095), so a pack generated on this
 * machine cannot change the results: ORDERS_D96A resolves to the committed sample.
 */
const SAMPLES_ONLY = packSource({ roots: [] });

async function spur(...argv: string[]) {
  return spurWith({}, ...argv);
}

async function spurWith(over: Partial<CliIo>, ...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    cwd: FIXTURES,
    packs: SAMPLES_ONLY,
    ...over,
  });
  return { code, stdout, stderr };
}

describe('WP-205 spur mapping test exit codes', () => {
  it('section-18 AC10 exits 0 on a folder whose cases all pass', async () => {
    const r = await spur('mapping', 'test', 'orders-pass');
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toBe('pass no-qty\npass po-7001\n\n2 passed, 0 failed\n');
    expect(r.stderr).toBe('');
  });

  it('section-18 AC10 exits 1 when a case fails, and prints its diff and error location', async () => {
    const r = await spur('mapping', 'test', fixture('orders-bench'));
    expect(r.code).toBe(EXIT_FAILED);
    expect(r.stdout).toContain('FAIL differs\npass pass\nFAIL throws\n');
    expect(r.stdout).toContain(
      '--- differs\n@@ document 1 lines[1]/line[1] item @@\n-ITEM-0009\n+ITEM-0001\n',
    );
    expect(r.stdout).toContain(
      '--- throws\nMAPPING_ERROR at mapping.ts:7:15: Error: order THROW-1 cannot be mapped\n',
    );
    expect(r.stdout).toMatch(/1 passed, 2 failed\n$/);
  });

  it('REQ-SCR-001 AC10 exits 1 when the mapping does not compile, with the diagnostic location', async () => {
    const r = await spur('mapping', 'test', 'orders-broken');
    expect(r.code).toBe(EXIT_FAILED);
    expect(r.stdout).toMatch(
      /^compile error MAPPING_ERROR at mapping\.ts:1:30: Import of "node:fs"/,
    );
    expect(r.stdout).toContain('FAIL po-7001');
    expect(r.stdout).not.toContain('---');
  });

  it('section-18 AC10 exits 2 for a missing folder', async () => {
    const r = await spur('mapping', 'test', 'no-such-folder');
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.stderr).toMatch(/no-such-folder is not a folder/);
    expect(r.stdout).toBe('');
  });

  it('Q-227 AC10 exits 2 for a malformed or invalid ctx.json', async () => {
    const dir = copyFixture('orders-pass');
    writeFileSync(join(dir, 'cases/po-7001/ctx.json'), '{ "partners": ');
    const bad = await spur('mapping', 'test', dir);
    expect(bad.code).toBe(EXIT_USAGE);
    expect(bad.stderr).toMatch(/Fixture .*ctx\.json is not valid JSON/);

    writeFileSync(join(dir, 'cases/po-7001/ctx.json'), '{ "route": { "code": 1 }, "token": "x" }');
    const invalid = await spur('mapping', 'test', dir);
    expect(invalid.code).toBe(EXIT_USAGE);
    expect(invalid.stderr).toContain('cases/po-7001/ctx.json is invalid');
    expect(invalid.stderr).toContain('route.code');
    expect(invalid.stderr).toContain('token');
  });

  it('section-18 AC10 --json prints a report that parses with the library result schema', async () => {
    const r = await spur('mapping', 'test', 'orders-bench', '--json');
    expect(r.code).toBe(EXIT_FAILED);
    const report = mappingTestReportSchema.parse(JSON.parse(r.stdout));
    expect(report).toMatchObject({ passed: 1, failed: 2 });
    expect(report.cases.map((c) => c.id)).toEqual(['differs', 'pass', 'throws']);
  });

  it('section-18 AC10 --case runs one case; an unknown case is a usage error', async () => {
    const one = await spur('mapping', 'test', 'orders-bench', '--case', 'pass');
    expect(one.code).toBe(EXIT_OK);
    expect(one.stdout).toBe('pass pass\n\n1 passed, 0 failed\n');
    const unknown = await spur('mapping', 'test', 'orders-bench', '--case', 'nope');
    expect(unknown.code).toBe(EXIT_USAGE);
    expect(unknown.stderr).toContain('There is no case named nope');
  });

  // Each child starts Node, loads the CLI and, for a real folder, compiles the mapping and starts
  // the sandbox: about 1 s of CPU. One after another, the three took 12 to 20 s on a CI runner
  // shared with every other package's tests, so they run side by side. The child for the missing
  // folder loads no sandbox (main.ts loads each command's modules on demand).
  it('section-18 AC10 the bin runs as a child process with the same exit codes', async () => {
    const run = promisify(execFile);
    const bin = (dir: string) => run(process.execPath, [BIN, 'mapping', 'test', dir]);
    const rejection = <E>(p: Promise<unknown>) => p.then(() => null).catch((e: E) => e);
    const [ok, failed, usage] = await Promise.all([
      bin(fixture('orders-pass')),
      rejection<{ code: number; stdout: string }>(bin(fixture('orders-bench'))),
      rejection<{ code: number; stderr: string }>(bin(join(FIXTURES, 'nope'))),
    ]);
    expect(ok.stdout).toContain('2 passed, 0 failed');
    expect(failed?.code).toBe(1);
    expect(failed?.stdout).toContain('@@ document 1 lines[2]/line[1] quantity @@');
    expect(usage?.code).toBe(2);
    expect(usage?.stderr).toMatch(/nope is not a folder/);
  });

  // The regression of #207: a static import of the local worker runtime loaded over two thousand
  // modules at the start of every command and pushed the test above past its time limit in CI.
  // `--help` also loads no test bench, sandbox or grammar loader: only `spur mapping test` does.
  it('WP-310 the bin loads neither the worker runtime nor the database unless spur run connects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spur-cli-wp310-'));
    temps.push(dir);
    const hook = join(dir, 'record-loads.mjs');
    writeFileSync(
      hook,
      [
        "import { registerHooks } from 'node:module';",
        'const heavy = new Set();',
        'const bench = new Set();',
        'registerHooks({ load(url, context, next) {',
        '  const m = /\\/(apps\\/worker|packages\\/db|node_modules\\/@spur\\/(?:worker|db))\\//.exec(url);',
        '  if (m) heavy.add(m[1]);',
        '  const b = /\\/(?:packages|node_modules\\/@spur)\\/(script-runtime|grammar|edi-core)\\//.exec(url);',
        '  if (b) bench.add(b[1]);',
        '  return next(url, context);',
        '} });',
        "process.on('exit', () => process.stderr.write('heavy-modules:' + [...heavy].join(',') + '\\n'",
        "  + 'bench-modules:' + [...bench].sort().join(',') + '\\n'));",
        '',
      ].join('\n'),
    );
    const run = promisify(execFile);
    // The child must also exit by itself: nothing a command starts may keep the process alive.
    const opts = { timeout: 15_000 };
    const ok = await run(
      process.execPath,
      ['--import', hook, BIN, 'mapping', 'test', fixture('orders-pass')],
      opts,
    );
    expect(ok.stdout).toContain('2 passed, 0 failed');
    expect(ok.stderr).toContain('heavy-modules:\n');
    expect(ok.stderr).toContain('bench-modules:edi-core,grammar,script-runtime\n');
    const help = await run(process.execPath, ['--import', hook, BIN, '--help'], opts);
    expect(help.stderr).toContain('heavy-modules:\n');
    expect(help.stderr).toContain('bench-modules:\n');
  });
});

describe('WP-205 spur mapping test usage warnings', () => {
  const REQUIRED_LINE =
    'warning USAGE_REQUIRED_NOT_SET header orderNumber: The output field is marked usage: required, and the mapping never sets it';
  // The ORDERS sample marks BGM C002.1131 not-used, and the fixture reads it.
  const NOT_USED_LINE =
    'warning USAGE_NOT_USED_READ BGM C002.1131: The input field is marked not-used, and the mapping reads it';

  it('section-14 AC11 text mode prints each usage warning; warnings do not fail the run', async () => {
    const r = await spur('mapping', 'test', 'orders-usage');
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toBe(
      `pass po-7001\n\n${NOT_USED_LINE}\n${REQUIRED_LINE}\n\n1 passed, 0 failed\n`,
    );
    expect(r.stderr).toBe('');
  });

  it('section-14 AC11 a failing case that also has warnings still exits 1', async () => {
    const dir = copyFixture('orders-usage');
    const expected = join(dir, 'cases', 'po-7001', 'expected.json');
    writeFileSync(expected, readFileSync(expected, 'utf8').replace('ITEM-0001', 'ITEM-9999'));
    const r = await spur('mapping', 'test', dir);
    expect(r.code).toBe(EXIT_FAILED);
    expect(r.stdout).toContain('FAIL po-7001');
    expect(r.stdout).toContain(REQUIRED_LINE);
    const json = await spur('mapping', 'test', dir, '--json');
    expect(json.code).toBe(EXIT_FAILED);
    expect(mappingTestReportSchema.parse(JSON.parse(json.stdout)).warnings).toHaveLength(2);
  });

  it('section-14 AC11 --json keeps only the report, warnings included, on stdout', async () => {
    const r = await spur('mapping', 'test', 'orders-usage', '--json');
    expect(r.code).toBe(EXIT_OK);
    const report = mappingTestReportSchema.parse(JSON.parse(r.stdout));
    expect(report.warnings).toEqual([
      {
        code: 'USAGE_NOT_USED_READ',
        severity: 'warning',
        message: 'The input field is marked not-used, and the mapping reads it',
        path: 'BGM',
        fieldAddr: 'C002.1131',
      },
      {
        code: 'USAGE_REQUIRED_NOT_SET',
        severity: 'warning',
        message: 'The output field is marked usage: required, and the mapping never sets it',
        path: 'header',
        fieldAddr: 'orderNumber',
      },
    ]);
    expect(r.stdout).not.toContain('warning USAGE');
  });

  it('section-14 AC11 a folder grammar marking an input field not-used warns when the mapping reads it', async () => {
    const dir = copyFixture('orders-usage');
    mkdirSync(join(dir, 'grammars'));
    const sample = fileURLToPath(
      new URL(
        '../../../packages/grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml',
        import.meta.url,
      ),
    );
    writeFileSync(join(dir, 'grammars', 'orders.yaml'), readFileSync(sample));
    const r = await spur('mapping', 'test', dir);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stdout).toContain(NOT_USED_LINE);
    expect(r.stdout).toContain(REQUIRED_LINE);
  });
});

describe('WP-205 spur usage', () => {
  it('section-18 usage errors exit 2, help exits 0', async () => {
    expect((await spur()).code).toBe(EXIT_USAGE);
    expect(await spur('--help')).toEqual({ code: EXIT_OK, stdout: USAGE, stderr: '' });
    expect((await spur('mapping', 'test', '-h')).stdout).toBe(USAGE);
    const unknown = await spur('mapping', 'push');
    expect(unknown.code).toBe(EXIT_USAGE);
    expect(unknown.stderr).toContain('unknown command mapping push');
    const option = await spur('mapping', 'test', 'orders-pass', '--verbose');
    expect(option.code).toBe(EXIT_USAGE);
    expect(option.stderr).toContain("Unknown option '--verbose'");
    expect((await spur('mapping', 'test')).code).toBe(EXIT_USAGE);
    expect((await spur('mapping', 'test', 'a', 'b')).stderr).toContain('takes one folder');
  });

  it('section-18 an error main does not classify prints one line without a stack and exits 2, not 1', async () => {
    const spurError = await spurWith(
      {
        packs: () => {
          throw new SpurError('INTERNAL', 'pack store broke\nsecond line');
        },
      },
      'mapping',
      'test',
      'orders-pass',
    );
    expect(spurError).toEqual({
      code: EXIT_USAGE,
      stdout: '',
      stderr: 'spur: INTERNAL: pack store broke\n',
    });
    const plain = await spurWith(
      {
        packs: () => {
          throw new TypeError('boom');
        },
      },
      'mapping',
      'test',
      'orders-pass',
    );
    expect(plain.stderr).toBe('spur: TypeError: boom\n');
    expect(plain.code).toBe(EXIT_USAGE);
    const thrown = await spurWith(
      {
        packs: () => {
          throw 'odd';
        },
      },
      'mapping',
      'test',
      'orders-pass',
    );
    expect(thrown.stderr).toBe('spur: Error: odd\n');
    // main itself still lets it through, for callers that classify errors themselves.
    await expect(
      main(['mapping', 'test', 'orders-pass'], {
        stdout: () => {},
        stderr: () => {},
        cwd: FIXTURES,
        packs: () => {
          throw new TypeError('boom');
        },
      }),
    ).rejects.toThrow('boom');
  });

  it('Q-226 non-.ts files in lib/ are ignored with a warning on stderr', async () => {
    const dir = copyFixture('orders-pass');
    mkdirSync(join(dir, 'lib/sub'), { recursive: true });
    writeFileSync(join(dir, 'lib/README.md'), '# notes');
    writeFileSync(join(dir, 'lib/sub/helper.js'), 'export {};');
    writeFileSync(join(dir, 'lib/sub/ok.ts'), 'export const ok = 1;');
    const r = await spur('mapping', 'test', dir);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stderr).toBe(
      'spur: warning: lib/README.md is ignored: lib modules are .ts files\n' +
        'spur: warning: lib/sub/helper.js is ignored: lib modules are .ts files\n',
    );
  });
});

describe('WP-205 spur mapping test folders', () => {
  it('Q-226 Q-227 reads lib/ modules and grammars/ files from the folder', async () => {
    const dir = copyFixture('orders-pass');
    mkdirSync(join(dir, 'lib/util'), { recursive: true });
    writeFileSync(
      join(dir, 'lib/util/upper.ts'),
      'export const upper = (s: string) => s.toUpperCase();\n',
    );
    const acme = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL(
            '../../../packages/grammar-packs/samples/json/acme_order_v1.sample.json',
            import.meta.url,
          ),
        ),
        'utf8',
      ),
    ) as Record<string, unknown>;
    mkdirSync(join(dir, 'grammars'));
    writeFileSync(
      join(dir, 'grammars/acme.json'),
      JSON.stringify({ ...acme, messageType: 'acme_local' }),
    );
    writeFileSync(join(dir, 'grammars/notes.txt'), 'not a grammar');
    writeFileSync(
      join(dir, 'mapping.json'),
      JSON.stringify({
        from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
        to: { editype: 'json', messageType: 'acme_local' },
      }),
    );
    const source = readFileSync(join(dir, 'mapping.ts'), 'utf8')
      .replace(
        "import { defineMapping } from '@spur/mapping-sdk';",
        "import { defineMapping } from '@spur/mapping-sdk';\nimport { upper } from '@lib/util/upper';",
      )
      .replace(
        'const out = ctx.newDoc();',
        "const out = ctx.newDoc({ editype: 'json', messageType: upper('acme_local').toLowerCase() });",
      );
    writeFileSync(join(dir, 'mapping.ts'), source);
    const r = await spur('mapping', 'test', dir);
    expect(r.stdout).toBe('pass no-qty\npass po-7001\n\n2 passed, 0 failed\n');
    expect(r.stderr).toBe(
      'spur: warning: grammars/notes.txt is ignored: grammar files are .yaml, .yml or .json\n',
    );
    expect(r.code).toBe(EXIT_OK);
  });

  it('Q-226 a lib/ symlink back to a folder being read is skipped with a warning, not followed', async () => {
    const dir = copyFixture('orders-pass');
    mkdirSync(join(dir, 'lib/sub'), { recursive: true });
    writeFileSync(join(dir, 'lib/sub/ok.ts'), 'export const ok = 1;');
    symlinkSync(join(dir, 'lib'), join(dir, 'lib/self'));
    symlinkSync(join(dir, 'lib'), join(dir, 'lib/sub/up'));
    // A symlink to a folder outside the loop is read like any folder.
    mkdirSync(join(dir, 'shared'));
    writeFileSync(join(dir, 'shared/pad.ts'), 'export const pad = 1;');
    symlinkSync(join(dir, 'shared'), join(dir, 'lib/shared'));
    const r = await spur('mapping', 'test', dir);
    expect(r.code).toBe(EXIT_OK);
    expect(r.stderr).toBe(
      'spur: warning: lib/self is skipped: it links back to a folder being read\n' +
        'spur: warning: lib/sub/up is skipped: it links back to a folder being read\n',
    );
  });

  it('Q-227 a folder that cannot be read is a usage error naming the problem', async () => {
    const cases: Array<[string, (dir: string) => void, RegExp]> = [
      ['no mapping', (d) => rmSync(join(d, 'mapping.ts')), /Cannot read mapping /],
      [
        'bad ref',
        (d) => writeFileSync(join(d, 'mapping.json'), '{"from":{}}'),
        /mapping\.json is invalid: from\.editype/,
      ],
      ['no cases', (d) => rmSync(join(d, 'cases'), { recursive: true }), /has no cases folder/],
      ['no input', (d) => rmSync(join(d, 'cases/po-7001/input.edi')), /has no input\.\* file/],
      [
        'two inputs',
        (d) => writeFileSync(join(d, 'cases/po-7001/input.txt'), 'x'),
        /more than one input\.\* file/,
      ],
      [
        'bad grammar',
        (d) => {
          mkdirSync(join(d, 'grammars'));
          writeFileSync(join(d, 'grammars/x.yaml'), 'grammar: 2\n');
        },
        /Grammar .*grammars\/x\.yaml is invalid/,
      ],
      [
        'unknown grammar',
        (d) =>
          writeFileSync(
            join(d, 'mapping.json'),
            '{"from":{"editype":"edifact","messageType":"ORDERS_D96A"},"to":{"editype":"json","messageType":"nope"}}',
          ),
        /Grammar json\/nope not found/,
      ],
      // Unreadable entries, made with EISDIR and dangling symlinks so the test holds as root.
      [
        'input is a folder',
        (d) => {
          rmSync(join(d, 'cases/po-7001/input.edi'));
          mkdirSync(join(d, 'cases/po-7001/input.edi'));
        },
        /Cannot read input .*input\.edi$/m,
      ],
      [
        'expected is a folder',
        (d) => {
          rmSync(join(d, 'cases/po-7001/expected.json'));
          mkdirSync(join(d, 'cases/po-7001/expected.json'));
        },
        /Cannot read expected file /,
      ],
      [
        'input is a dangling symlink',
        (d) => {
          rmSync(join(d, 'cases/po-7001/input.edi'));
          symlinkSync(join(d, 'missing.edi'), join(d, 'cases/po-7001/input.edi'));
        },
        /Cannot read input /,
      ],
      [
        'case folder is a dangling symlink',
        (d) => symlinkSync(join(d, 'missing-case'), join(d, 'cases/broken')),
        /Cannot list case folder .*broken$/m,
      ],
      [
        'cases is a file',
        (d) => {
          rmSync(join(d, 'cases'), { recursive: true });
          writeFileSync(join(d, 'cases'), 'x');
        },
        /cases folder .*cases is not a readable folder/,
      ],
      // Sweep: no file or folder that is there but cannot be read is taken as absent.
      [
        'ctx.json is a dangling symlink',
        (d) => {
          rmSync(join(d, 'cases/po-7001/ctx.json'));
          symlinkSync(join(d, 'missing.json'), join(d, 'cases/po-7001/ctx.json'));
        },
        /Cannot read Fixture .*ctx\.json$/m,
      ],
      [
        'ctx.json is a symlink loop',
        (d) => {
          rmSync(join(d, 'cases/po-7001/ctx.json'));
          symlinkSync(join(d, 'cases/po-7001/ctx.json'), join(d, 'cases/po-7001/ctx.json'));
        },
        /Cannot read Fixture .*ctx\.json$/m,
      ],
      [
        'ctx.json is a folder',
        (d) => {
          rmSync(join(d, 'cases/po-7001/ctx.json'));
          mkdirSync(join(d, 'cases/po-7001/ctx.json'));
        },
        /Cannot read Fixture /,
      ],
      [
        'mapping.ts is a dangling symlink',
        (d) => {
          rmSync(join(d, 'mapping.ts'));
          symlinkSync(join(d, 'gone.ts'), join(d, 'mapping.ts'));
        },
        /Cannot read mapping /,
      ],
      [
        'mapping.json is a symlink loop',
        (d) => {
          rmSync(join(d, 'mapping.json'));
          symlinkSync(join(d, 'mapping.json'), join(d, 'mapping.json'));
        },
        /Cannot read mapping\.json /,
      ],
      [
        'lib is a dangling symlink',
        (d) => symlinkSync(join(d, 'gone'), join(d, 'lib')),
        /lib folder .*lib is not a readable folder/,
      ],
      [
        'lib is a file',
        (d) => writeFileSync(join(d, 'lib'), 'x'),
        /lib folder .*lib is not a readable folder/,
      ],
      [
        'lib module is a dangling symlink',
        (d) => {
          mkdirSync(join(d, 'lib'));
          symlinkSync(join(d, 'gone.ts'), join(d, 'lib/gone.ts'));
        },
        /Cannot read lib module .*gone\.ts$/m,
      ],
      [
        'grammars is a symlink loop',
        (d) => symlinkSync(join(d, 'grammars'), join(d, 'grammars')),
        /grammars folder .*grammars is not a readable folder/,
      ],
      [
        'grammar file is a dangling symlink',
        (d) => {
          mkdirSync(join(d, 'grammars'));
          symlinkSync(join(d, 'gone.yaml'), join(d, 'grammars/gone.yaml'));
        },
        /Cannot read grammar .*gone\.yaml$/m,
      ],
      [
        'cases is a dangling symlink',
        (d) => {
          rmSync(join(d, 'cases'), { recursive: true });
          symlinkSync(join(d, 'gone'), join(d, 'cases'));
        },
        /cases folder .*cases is not a readable folder/,
      ],
      [
        'case folder is a symlink loop',
        (d) => symlinkSync(join(d, 'cases/loop'), join(d, 'cases/loop')),
        /Cannot list case folder .*loop$/m,
      ],
      [
        'ctx.json is null',
        (d) => writeFileSync(join(d, 'cases/po-7001/ctx.json'), 'null'),
        /cases\/po-7001\/ctx\.json must hold a JSON object, not null/,
      ],
    ];
    for (const [label, breakIt, message] of cases) {
      const dir = copyFixture('orders-pass');
      breakIt(dir);
      const r = await spur('mapping', 'test', dir);
      expect(r.code, label).toBe(EXIT_USAGE);
      expect(r.stderr, label).toMatch(message);
      // One line, no stack trace.
      expect(r.stderr.trimEnd().split('\n'), label).toHaveLength(1);
    }
  });

  /** A folder of generated packs holding one invented D96A message grammar (no UNECE text). */
  function inventedPacks(): string {
    const root = mkdtempSync(join(tmpdir(), 'spur-cli-q1095-'));
    temps.push(root);
    mkdirSync(join(root, 'D96A'));
    writeFileSync(join(root, 'D96A/manifest.json'), '{"format":1,"release":"D96A"}\n');
    const grammar = {
      grammar: 1,
      editype: 'edifact',
      messageType: 'ORDERS_D96A',
      version: 1,
      extends: null,
      title: 'Invented full order (generated pack stand-in)',
      syntax: {
        charset: 'UNOC',
        separators: { segment: "'", element: '+', component: ':', repetition: '*', release: '?' },
        decimalMark: '.',
        strictness: { unknownRecord: 'error', length: 'error', mandatory: 'error', codes: 'warn' },
      },
      envelope: { kind: 'edifact', documentStart: 'UNH', documentEnd: 'UNT' },
      structure: [
        { record: 'UNH', min: 1, max: 1 },
        { record: 'UNT', min: 1, max: 1 },
      ],
      records: {
        UNH: { fields: [{ id: 'ref', type: 'AN', max: 14, req: true }] },
        UNT: { fields: [{ id: 'count', type: 'AN', max: 6, req: true }] },
      },
    };
    writeFileSync(join(root, 'D96A/ORDERS_D96A.json'), JSON.stringify(grammar));
    return root;
  }

  it('WP-205 SPEC-Q-242 Q-1095 a generated D.96A pack resolves before the samples', () => {
    const packs = packSource({ roots: [join(tmpdir(), 'spur-cli-q1095-none'), inventedPacks()] });
    const orders = packs('edifact', 'ORDERS_D96A');
    expect(orders?.title).toBe('Invented full order (generated pack stand-in)');
    expect(packs('edifact', 'ORDERS_D96A')).toBe(orders);
    expect(packs('json', 'acme_order_v1')?.messageType).toBe('acme_order_v1');
    expect(packs('x12', 'ZZ_DEMO_ORDER')?.editype).toBe('x12');
    // With the release's pack present, a message it lacks is simply not found.
    expect(packs('edifact', 'NOPE01_D96A')).toBeUndefined();
    expect(packs('edifact', '../manifest')).toBeUndefined();
  });

  it('WP-205 Q-1095 without a generated pack the samples resolve and a directory type says how to generate it', () => {
    const none = join(tmpdir(), 'spur-cli-q1095-none');
    const packs = packSource({ roots: [none] });
    expect(packs('edifact', 'ORDERS_D96A')?.title).toContain('D.96A');
    expect(packs('edifact', 'not_a_directory_type')).toBeUndefined();
    let error: unknown;
    try {
      packs('edifact', 'INVOIC_D96A');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SpurError);
    expect((error as SpurError).code).toBe('GRAMMAR_INVALID');
    expect((error as SpurError).message).toContain(
      `needs the UN/EDIFACT D96A pack, which Spur does not ship (Q-1095), and none was found in ${join(none, 'D96A')}`,
    );
    expect((error as SpurError).message).toContain(
      'pnpm --filter @spur/edifact-importer run import -- --release D96A --source <download folder>',
    );
    expect((error as SpurError).message).toContain(`set ${EDIFACT_PACKS_ENV}`);
  });

  it('WP-205 Q-1095 the generated packs are looked up in grammar-packs, then SPUR_EDIFACT_PACKS', () => {
    const [own, ...rest] = generatedPackRoots({});
    expect(own?.replaceAll('\\', '/')).toMatch(/grammar-packs\/edifact$/);
    expect(rest).toEqual([]);
    expect(generatedPackRoots({ [EDIFACT_PACKS_ENV]: '' })).toHaveLength(1);
    expect(generatedPackRoots({ [EDIFACT_PACKS_ENV]: '/srv/packs' })).toEqual([own, '/srv/packs']);
  });

  it('WP-205 Q-1095 spur mapping test reports a missing directory pack on one line', async () => {
    const dir = copyFixture('orders-pass');
    for (const file of ['mapping.ts', 'mapping.json']) {
      const path = join(dir, file);
      writeFileSync(path, readFileSync(path, 'utf8').replace('ORDERS_D96A', 'ORDRSP_D96A'));
    }
    const r = await spurWith(
      { packs: packSource({ roots: [join(tmpdir(), 'spur-cli-q1095-none')] }) },
      'mapping',
      'test',
      dir,
    );
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.stderr).toMatch(/^spur: Grammar edifact\/ORDRSP_D96A needs the UN\/EDIFACT D96A pack/);
    expect(r.stderr.trimEnd().split('\n')).toHaveLength(1);
  });
});
