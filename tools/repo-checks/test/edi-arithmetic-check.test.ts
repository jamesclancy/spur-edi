import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  type EdiArithmeticFinding,
  findEdiArithmetic,
  programFromTsconfig,
} from '../src/edi-arithmetic-check.ts';
import { fixture, packageRoot, repoRoot } from './helpers.ts';

const dir = fixture('edi-arithmetic');
const cli = join(packageRoot, 'src/cli/edi-arithmetic-check.ts');

/** Runs the check CLI on a repository root, outside Vitest's coverage. */
const runCli = (root: string) => spawnSync(process.execPath, [cli, root], { encoding: 'utf8' });
const FIXTURES = ['plus-on-edi-value.ts', 'decimal-methods.ts'] as const;

// One program holds both fixtures, so the compiler starts once for the two AC6 tests. The
// lib matches packages/tsconfig/base.json; the default lib for the target would add the DOM.
let fixtureProgram: ts.Program | undefined;

function check(file: (typeof FIXTURES)[number]) {
  fixtureProgram ??= ts.createProgram(
    FIXTURES.map((name) => fixture('edi-arithmetic', name)),
    {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2024,
      lib: ['lib.es2024.d.ts'],
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowImportingTsExtensions: true,
      types: [],
    },
  );
  return findEdiArithmetic(fixtureProgram, (f) => f.endsWith(`/${file}`), dir);
}

describe('REQ-CON-005 edi-arithmetic check (Q-033)', () => {
  it('REQ-CON-005 WP-103 AC6 fails on + applied to a branded EDI value', () => {
    const findings = check('plus-on-edi-value.ts');
    expect(findings.map((f) => `${f.line}:${f.operator}`)).toEqual([
      '4:+',
      '9:+=',
      '10:*',
      '15:++',
      '16:-',
    ]);
    // Only direct operands count: `(qty * factor) + n` adds two native numbers.
    expect(findings[0]).toEqual({
      path: 'plus-on-edi-value.ts',
      line: 4,
      column: 17,
      operator: '+',
    });
  }, 60_000);

  it('REQ-CON-005 WP-103 AC6 passes on the same code written with Decimal methods', () => {
    expect(check('decimal-methods.ts')).toEqual([]);
  }, 60_000);

  it('REQ-CON-005 programFromTsconfig reports an unreadable tsconfig', () => {
    expect(() => programFromTsconfig(fixture('edi-arithmetic', 'missing.json'))).toThrow();
  });

  // The real packages make a program of about a thousand files each (their tests pull in
  // vitest's types). Built here, under Vitest's V8 coverage, that took 9 s alone and over 100 s
  // when CI ran every package's tests beside it; the CLI in a child process has no coverage.
  // The 60 s limit stays as headroom for a busy runner.
  it('REQ-CON-005 passes on the real edi-core and engine packages', () => {
    const result = runCli(repoRoot);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout) as EdiArithmeticFinding[]).toEqual([]);
    expect(result.status).toBe(0);
  }, 60_000);

  it('REQ-CON-005 the check CLI reports arithmetic in a covered package and exits 1', () => {
    const result = runCli(fixture('edi-arithmetic-repo'));
    expect(JSON.parse(result.stdout) as EdiArithmeticFinding[]).toEqual([
      { path: 'packages/edi-core/src/total.ts', line: 4, column: 17, operator: '+' },
    ]);
    expect(result.status).toBe(1);
  }, 60_000);
});
