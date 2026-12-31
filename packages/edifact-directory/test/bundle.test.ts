// WP-915 AC2 (REQ-CON-002): the package bundles for the browser with no Node built-ins, so the
// console can parse a directory the user uploads (WP-917, WP-918).
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const entry = new URL('../src/index.ts', import.meta.url).pathname;

describe('edifact-directory: browser bundle (WP-915)', () => {
  it('WP-915 AC2 REQ-CON-002 bundles for the browser without Node built-ins', async () => {
    const result = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      target: 'es2023',
      metafile: true,
      logLevel: 'silent',
    });
    expect(result.errors).toEqual([]);
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs.some((i) => i.endsWith('src/generate.ts'))).toBe(true);
    expect(
      inputs.filter((i) => i.startsWith('node:') || /(^|\/)node_modules\/@types\/node\//.test(i)),
    ).toEqual([]);
    const code = result.outputFiles[0]?.text ?? '';
    expect(code).not.toMatch(
      /from\s*["']node:|require\(["'](node:)?(fs|path|os|crypto|zlib|http|https|net)["']\)/,
    );
    expect(code).toContain('generateDirectory');
  });
});
