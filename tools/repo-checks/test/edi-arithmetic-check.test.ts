import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import {
  checkEdiArithmetic,
  findEdiArithmetic,
  programFromTsconfig,
} from '../src/edi-arithmetic-check.ts';
import { fixture, repoRoot } from './helpers.ts';

const dir = fixture('edi-arithmetic');

function check(file: string) {
  const program = ts.createProgram([fixture('edi-arithmetic', file)], {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowImportingTsExtensions: true,
    types: [],
  });
  return findEdiArithmetic(program, (f) => f.endsWith(file), dir);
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

  // A whole-program type check of real packages. On a cold CI shard it shares four cores with
  // every other package's tests and has taken over 60 s; the limit only guards against a hang.
  it('REQ-CON-005 passes on the real edi-core and engine packages', () => {
    expect(checkEdiArithmetic(repoRoot)).toEqual([]);
  }, 180_000);
});
