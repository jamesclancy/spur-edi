import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { fixture, repoRoot } from './helpers.ts';

// Each call builds a full TypeScript program. On a busy CI runner that can take well over
// vitest's 5 s default (seen 5.2 to 11.9 s while turbo runs other packages' tasks), so the
// typecheck tests get their own limit.
const TYPECHECK_TIMEOUT_MS = 60_000;

function typecheck(project: string): string[] {
  const configPath = fixture('typecheck', project, 'tsconfig.json');
  const read = ts.readConfigFile(configPath, (p) => readFileSync(p, 'utf8'));
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  return ts
    .getPreEmitDiagnostics(program)
    .map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`);
}

describe('TypeScript base config', () => {
  const base = JSON.parse(readFileSync(join(repoRoot, 'packages/tsconfig/base.json'), 'utf8')) as {
    compilerOptions: Record<string, unknown>;
  };

  it('REQ-CON-001 base config enables strict and noUncheckedIndexedAccess with NodeNext ESM resolution', () => {
    expect(base.compilerOptions).toMatchObject({
      strict: true,
      noUncheckedIndexedAccess: true,
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      verbatimModuleSyntax: true,
    });
  });

  it('REQ-CON-001 base config targets a Node 24 language level', () => {
    expect(base.compilerOptions.target).toBe('ES2024');
  });

  it('REQ-CON-001 library preset extends the base config', () => {
    const library = JSON.parse(
      readFileSync(join(repoRoot, 'packages/tsconfig/library.json'), 'utf8'),
    ) as { extends: string };
    expect(library.extends).toBe('./base.json');
  });

  it(
    'REQ-CON-001 indexing an array without a check fails typecheck',
    () => {
      const errors = typecheck('unchecked-index');
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(
        /^TS2322: Type 'number \| undefined' is not assignable to type 'number'/,
      );
    },
    TYPECHECK_TIMEOUT_MS,
  );

  it(
    'REQ-CON-001 indexing an array with a fallback passes typecheck',
    () => {
      expect(typecheck('checked-index')).toEqual([]);
    },
    TYPECHECK_TIMEOUT_MS,
  );
});
