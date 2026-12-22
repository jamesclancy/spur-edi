// WP-206 AC8 (REQ-CON-002, WP-511): the typegen entry bundles for the browser with no Node
// built-ins, so the mapping studio can run the generator on grammar bodies.
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';
import pkg from '../../package.json' with { type: 'json' };

const entry = new URL('../../src/typegen/index.ts', import.meta.url).pathname;

describe('grammar typegen: browser bundle (WP-206 AC8)', () => {
  it('REQ-CON-002 AC8 @spur/grammar/typegen bundles for the browser without Node built-ins', async () => {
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
    expect(inputs.some((i) => i.endsWith('src/typegen/emit.ts'))).toBe(true);
    expect(
      inputs.filter((i) => i.startsWith('node:') || /(^|\/)node_modules\/@types\/node\//.test(i)),
    ).toEqual([]);
    const code = result.outputFiles[0]?.text ?? '';
    expect(code).not.toMatch(/from\s*["']node:|require\(["'](node:)?(fs|path|os|crypto)["']\)/);
    expect(code).toContain('generateMessageTypes');
  });

  it('REQ-CON-002 AC8 the package exports the typegen entry', () => {
    expect(pkg.exports['./typegen']).toEqual({
      types: './dist/src/typegen/index.d.ts',
      default: './dist/src/typegen/index.js',
    });
  });
});
