import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { SCRIPT_EXPORTS_GLOBAL, SCRIPT_FILENAME, SDK_BINDING_GLOBAL } from '../src/abi.ts';
import { type CompileResult, type CompileSuccess, compileMapping } from '../src/compile.ts';

export const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/mappings/${name}`, import.meta.url), 'utf8');

export async function compileOk(input: unknown): Promise<CompileSuccess> {
  const result = await compileMapping(input);
  if (!result.ok) throw new Error(`expected success, got ${JSON.stringify(result.diagnostics)}`);
  return result;
}

export async function compileFails(input: unknown) {
  const result: CompileResult = await compileMapping(input);
  if (result.ok) throw new Error('expected compilation to fail');
  return result.diagnostics;
}

export interface StubMappingDef {
  from: { editype: string; messageType: string };
  to: { editype: string; messageType: string };
  map(...args: unknown[]): unknown;
}

/**
 * Evaluates a compiled script the way the sandbox does (bundle ABI), in node:vm with no
 * `require`, and returns the mapping's default export.
 */
export function evaluate(compiledJs: string): StubMappingDef {
  const sandbox: Record<string, unknown> = {
    [SDK_BINDING_GLOBAL]: { defineMapping: (def: StubMappingDef) => def },
  };
  runInNewContext(compiledJs, sandbox, { filename: SCRIPT_FILENAME });
  const exports = sandbox[SCRIPT_EXPORTS_GLOBAL] as { default: StubMappingDef };
  return exports.default;
}

/** 1-based line and column of the first occurrence of `needle` in `source`. */
export function positionOf(source: string, needle: string, from = 0) {
  const index = source.indexOf(needle, from);
  if (index < 0) throw new Error(`"${needle}" not found`);
  const before = source.slice(0, index).split('\n');
  return { line: before.length, column: (before.at(-1) ?? '').length + 1 };
}
