import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { mappingTestReportSchema } from '@spur/script-runtime';
import { afterAll, describe, expect, it } from 'vitest';
import { EXIT_FAILED, EXIT_OK, EXIT_USAGE, main, USAGE } from '../src/main.ts';
import { packSource } from '../src/packs.ts';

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

async function spur(...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await main(argv, {
    stdout: (t) => {
      stdout += t;
    },
    stderr: (t) => {
      stderr += t;
    },
    cwd: FIXTURES,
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

  it('section-18 AC10 the bin runs as a child process with the same exit codes', async () => {
    const run = promisify(execFile);
    const ok = await run(process.execPath, [BIN, 'mapping', 'test', fixture('orders-pass')]);
    expect(ok.stdout).toContain('2 passed, 0 failed');
    const failed = await run(process.execPath, [BIN, 'mapping', 'test', fixture('orders-bench')])
      .then(() => null)
      .catch((e: { code: number; stdout: string }) => e);
    expect(failed?.code).toBe(1);
    expect(failed?.stdout).toContain('@@ document 1 lines[2]/line[1] quantity @@');
    const usage = await run(process.execPath, [BIN, 'mapping', 'test', join(FIXTURES, 'nope')])
      .then(() => null)
      .catch((e: { code: number; stderr: string }) => e);
    expect(usage?.code).toBe(2);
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
    expect(r.code).toBe(EXIT_OK);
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
        /A grammar in .*grammars is invalid/,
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
    ];
    for (const [label, breakIt, message] of cases) {
      const dir = copyFixture('orders-pass');
      breakIt(dir);
      const r = await spur('mapping', 'test', dir);
      expect(r.code, label).toBe(EXIT_USAGE);
      expect(r.stderr, label).toMatch(message);
    }
  });

  it('WP-205 the shared packs resolve D.96A messages and samples, D.96A first (SPEC-Q-242)', () => {
    const packs = packSource();
    const orders = packs('edifact', 'ORDERS_D96A');
    expect(orders?.title).toContain('D.96A');
    expect(packs('edifact', 'ORDERS_D96A')).toBe(orders);
    expect(packs('json', 'acme_order_v1')?.messageType).toBe('acme_order_v1');
    expect(packs('x12', 'ZZ_DEMO_ORDER')?.editype).toBe('x12');
    expect(packs('edifact', 'NOPE_D96A')).toBeUndefined();
    expect(packs('edifact', '../manifest')).toBeUndefined();
  });
});
