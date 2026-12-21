// Compiles the example, negative and typed-path files against index.d.ts with the WP-001 strict
// settings, each in its own program, so the section 10 example never sees the augmentation.
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

function compilerOptions(): ts.CompilerOptions {
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) throw new Error('tsconfig.json not found');
  const { config } = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root);
  // Check index.d.ts itself too; the base config skips declaration files.
  return { ...parsed.options, skipLibCheck: false, noEmit: true };
}

function compile(files: string[]): { options: ts.CompilerOptions; errors: string[] } {
  const options = compilerOptions();
  const program = ts.createProgram(
    files.map((f) => `${root}${f}`),
    options,
  );
  const errors = ts.getPreEmitDiagnostics(program).map((d) => {
    const text = ts.flattenDiagnosticMessageText(d.messageText, '\n');
    if (!d.file || d.start === undefined) return text;
    const { line } = d.file.getLineAndCharacterOfPosition(d.start);
    return `${d.file.fileName}:${line + 1} ${text}`;
  });
  return { options, errors };
}

describe('mapping SDK type tests', () => {
  // SPEC-Q-021: TypeScript narrows after a `never` call only when the callee's identifiers carry
  // explicit type annotations; the example's `ctx` is contextually typed, so `qty` stays nullable
  // on the two lines after `ctx.fail`. Those two diagnostics are pinned; any other error fails.
  it('section-10 AC2 verbatim example compiles against SDK except the Q-021 narrowing gap', () => {
    const { options, errors } = compile(['test/examples/orders-to-json.ts']);
    expect(options.strict).toBe(true);
    expect(options.noUncheckedIndexedAccess).toBe(true);
    expect(errors.map((e) => e.replace(/^.*\/test\//, 'test/'))).toEqual([
      "test/examples/orders-to-json.ts:21 'qty' is possibly 'null'.",
      "test/examples/orders-to-json.ts:22 'qty' is possibly 'null'.",
    ]);
  });

  it('section-10 AC2 example with the Q-021 edit compiles with no errors', () => {
    const { options, errors } = compile(['test/examples/orders-to-json.q021.ts']);
    expect(options.strict).toBe(true);
    expect(options.noUncheckedIndexedAccess).toBe(true);
    expect(errors).toEqual([]);
  });

  it('section-10 AC4 AC5 negative type tests are all rejected', () => {
    expect(compile(['test/negative/misuse.ts']).errors).toEqual([]);
  });

  it('REQ-GRM-013 AC6b augmented MessageTypes rejects wrong paths and fields', () => {
    expect(compile(['test/typed-paths/augmented.ts']).errors).toEqual([]);
  });

  it('section-10 AC1 index.d.ts itself compiles without skipLibCheck', () => {
    expect(compile(['index.d.ts']).errors).toEqual([]);
  });
});
