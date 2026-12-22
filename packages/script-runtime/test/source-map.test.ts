import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { SCRIPT_FILENAME, SDK_BINDING_GLOBAL } from '../src/abi.ts';
import { mapStackTrace, resolveSourceLocation, topSourceLocation } from '../src/source-map.ts';
import { compileOk, evaluate, fixture, positionOf } from './helpers.ts';

const throws = fixture('throws.ts');

async function thrownStack() {
  const result = await compileOk({ entry: { path: 'throws.ts', source: throws } });
  const def = evaluate(result.compiledJs);
  try {
    def.map();
  } catch (error) {
    return { result, stack: (error as Error).stack ?? '' };
  }
  throw new Error('expected the mapping to throw');
}

describe('AC6 stack traces map to TypeScript lines', () => {
  it('REQ-SCR-008 maps the top frame of a node:vm stack to the line and column of the throw', async () => {
    const { result, stack } = await thrownStack();
    const throwAt = positionOf(throws, 'throw new Error');
    const newAt = positionOf(throws, 'new Error');
    const mapped = mapStackTrace(result.sourceMap, stack);
    const topFrame = mapped.split('\n')[1] ?? '';
    expect(topFrame).toMatch(/^\s+at check \(throws\.ts:\d+:\d+\)$/);
    const location = topSourceLocation(result.sourceMap, stack);
    expect(location?.file).toBe('throws.ts');
    expect(location?.line).toBe(throwAt.line);
    // V8 reports the `new Error` expression; esbuild maps it to the TypeScript token.
    expect([throwAt.column, newAt.column]).toContain(location?.column);
    expect(topFrame).toContain(`throws.ts:${location?.line}:${location?.column}`);
  });

  it('REQ-SCR-008 maps the caller frame in map() too', async () => {
    const { result, stack } = await thrownStack();
    const mapped = mapStackTrace(result.sourceMap, stack);
    expect(mapped).toContain(`throws.ts:${positionOf(throws, 'check({').line}:`);
  });
});

describe('resolveSourceLocation', () => {
  it('REQ-SCR-008 maps a generated position to the TypeScript file, line and column', async () => {
    const result = await compileOk({ entry: { path: 'throws.ts', source: throws } });
    const generated = positionOf(result.compiledJs, 'throw new Error');
    expect(resolveSourceLocation(result.sourceMap, generated)).toEqual({
      file: 'throws.ts',
      ...positionOf(throws, 'throw new Error'),
    });
  });

  it('REQ-SCR-008 returns null for positions without a mapping', async () => {
    const result = await compileOk({ entry: { path: 'throws.ts', source: throws } });
    expect(resolveSourceLocation(result.sourceMap, { line: 1, column: 1 })).toBeNull();
    expect(resolveSourceLocation(result.sourceMap, { line: 0, column: 1 })).toBeNull();
    expect(resolveSourceLocation(result.sourceMap, { line: 1, column: 0 })).toBeNull();
    expect(resolveSourceLocation(result.sourceMap, { line: 99_999, column: 1 })).toBeNull();
  });
});

describe('mapStackTrace', () => {
  it('REQ-SCR-008 maps QuickJS frames, with and without a column', async () => {
    const result = await compileOk({ entry: { path: 'throws.ts', source: throws } });
    const generated = positionOf(result.compiledJs, 'throw new Error');
    const { line, column } = positionOf(throws, 'throw new Error');
    const stack = [
      'Error: negative quantity -1',
      `    at check (${SCRIPT_FILENAME}:${generated.line}:${generated.column})`,
      `    at check (${SCRIPT_FILENAME}:${generated.line})`,
      `    at ${SCRIPT_FILENAME}:${generated.line}:${generated.column}`,
    ].join('\n');
    const mapped = mapStackTrace(result.sourceMap, stack).split('\n');
    expect(mapped[0]).toBe('Error: negative quantity -1');
    expect(mapped[1]).toBe(`    at check (throws.ts:${line}:${column})`);
    expect(mapped[2]).toMatch(new RegExp(`^    at check \\(throws\\.ts:${line}:\\d+\\)$`));
    expect(mapped[3]).toBe(`    at throws.ts:${line}:${column}`);
  });

  it('REQ-SCR-008 leaves frames of other files, unmapped positions and plain lines alone', async () => {
    const result = await compileOk({ entry: { path: 'throws.ts', source: throws } });
    const stack = [
      'Error: x',
      '    at host (node:internal/vm:1:2)',
      `    at helper (${SCRIPT_FILENAME}:1:1)`,
      '    at <anonymous>',
    ].join('\n');
    expect(mapStackTrace(result.sourceMap, stack)).toBe(stack);
    expect(topSourceLocation(result.sourceMap, stack)).toBeNull();
  });

  it('REQ-SCR-008 honours a custom generated file name', async () => {
    const result = await compileOk({ entry: { path: 'throws.ts', source: throws } });
    const generated = positionOf(result.compiledJs, 'throw new Error');
    const stack = `Error\n    at check (eval.js:${generated.line}:${generated.column})`;
    expect(mapStackTrace(result.sourceMap, stack)).toBe(stack);
    expect(mapStackTrace(result.sourceMap, stack, { generatedFile: 'eval.js' })).toContain(
      'throws.ts:',
    );
    expect(topSourceLocation(result.sourceMap, stack, { generatedFile: 'eval.js' })?.file).toBe(
      'throws.ts',
    );
  });

  it('REQ-SCR-008 needs the SDK binding global at evaluation time', async () => {
    const result = await compileOk({ entry: { path: 'throws.ts', source: throws } });
    expect(() => runInNewContext(result.compiledJs, {}, { filename: SCRIPT_FILENAME })).toThrow();
    expect(SDK_BINDING_GLOBAL).toBe('__spurSdk');
  });
});
