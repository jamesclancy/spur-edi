import { beforeEach, describe, expect, it, vi } from 'vitest';

const buildSpy = vi.hoisted(() => ({ calls: 0 }));

vi.mock('esbuild', async (importOriginal) => {
  const original = await importOriginal<typeof import('esbuild')>();
  return {
    ...original,
    build: (...args: Parameters<typeof original.build>) => {
      buildSpy.calls += 1;
      return original.build(...args);
    },
  };
});

const { compileMapping } = await import('../../src/compile.ts');
const { MAX_SOURCE_BYTES } = await import('../../src/abi.ts');

/** A comment-padded module of exactly `bytes` UTF-8 bytes. */
function sourceOfBytes(bytes: number, head = 'export default 1;\n'): string {
  const padded = `${head}//`;
  return padded + 'x'.repeat(bytes - Buffer.byteLength(padded, 'utf8'));
}

describe('AC5 1 MB file limit', () => {
  beforeEach(() => {
    buildSpy.calls = 0;
  });

  it('REQ-SEC-007 rejects an entry of 1,048,577 bytes without invoking esbuild', async () => {
    const source = sourceOfBytes(MAX_SOURCE_BYTES + 1);
    const result = await compileMapping({ entry: { path: 'big.ts', source } });
    expect(result).toEqual({
      ok: false,
      diagnostics: [
        {
          code: 'MAPPING_ERROR',
          message: expect.stringContaining('1048577 bytes'),
          file: 'big.ts',
          line: 1,
          column: 1,
        },
      ],
    });
    expect(buildSpy.calls).toBe(0);
  });

  it('REQ-SEC-007 rejects a lib file of 1,048,577 bytes without invoking esbuild', async () => {
    const result = await compileMapping({
      entry: { path: 'm.ts', source: "import x from '@lib/big';\nexport default x;\n" },
      libModules: { '@lib/big': sourceOfBytes(MAX_SOURCE_BYTES + 1) },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.diagnostics[0]?.file).toBe('@lib/big');
    expect(buildSpy.calls).toBe(0);
  });

  it('REQ-SEC-007 counts UTF-8 bytes, not characters', async () => {
    // 'é' is two bytes: the source has fewer characters than the limit but more bytes.
    const source = `export default 1;\n//${'é'.repeat(MAX_SOURCE_BYTES / 2)}`;
    expect(source.length).toBeLessThan(MAX_SOURCE_BYTES);
    const result = await compileMapping({ entry: { path: 'wide.ts', source } });
    expect(result.ok).toBe(false);
    expect(buildSpy.calls).toBe(0);
  });

  it('REQ-SEC-007 accepts entry and lib files of exactly 1,048,576 bytes', async () => {
    const entry = sourceOfBytes(
      MAX_SOURCE_BYTES,
      "import x from '@lib/edge';\nexport default x;\n",
    );
    const lib = sourceOfBytes(MAX_SOURCE_BYTES, 'export default 2;\n');
    expect(Buffer.byteLength(entry, 'utf8')).toBe(1_048_576);
    expect(Buffer.byteLength(lib, 'utf8')).toBe(1_048_576);
    const result = await compileMapping({
      entry: { path: 'edge.ts', source: entry },
      libModules: { '@lib/edge': lib },
    });
    expect(result.ok).toBe(true);
    expect(buildSpy.calls).toBe(1);
  });
});
