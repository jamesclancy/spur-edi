import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

declare global {
  interface ImportMeta {
    glob(
      pattern: string,
      options: { query: '?raw'; import: 'default'; eager: true },
    ): Record<string, string>;
  }
}

const sources = import.meta.glob('../src/**/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

const IO_MODULES = [
  'fs',
  'fs/promises',
  'net',
  'http',
  'https',
  'http2',
  'child_process',
  'dgram',
  'dns',
  'tls',
  'worker_threads',
  'cluster',
  'readline',
];

const IMPORT =
  /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function importsOf(source: string): string[] {
  return [...source.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? '');
}

describe('package boundary', () => {
  it('REQ-CON-002 finds the package sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(10);
  });

  it('REQ-CON-002 imports no Node I/O module and no AWS SDK', () => {
    for (const [file, source] of Object.entries(sources)) {
      for (const specifier of importsOf(source)) {
        const bare = specifier.replace(/^node:/, '');
        expect(IO_MODULES, `${file} imports ${specifier}`).not.toContain(bare);
        expect(specifier.startsWith('@aws-sdk/'), `${file} imports ${specifier}`).toBe(false);
        expect(
          specifier.startsWith('.') || ['zod', 'uuid'].includes(specifier),
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it('REQ-CON-002 depends only on the allowed runtime packages', () => {
    const allowed = ['decimal.js', 'uuid', 'zod'];
    for (const dep of Object.keys(pkg.dependencies)) expect(allowed).toContain(dep);
  });
});
