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
          // WP-536 (SPEC-Q-571): fflate for the config bundle archive.
          specifier.startsWith('.') || ['zod', 'uuid', 'fflate'].includes(specifier),
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it('REQ-CON-002 depends only on the allowed runtime packages', () => {
    const allowed = ['decimal.js', 'fflate', 'uuid', 'zod'];
    for (const dep of Object.keys(pkg.dependencies)) expect(allowed).toContain(dep);
  });

  it('REQ-CON-002 WP-536 AC4 imports no GraphQL, Pothos or database package', () => {
    const banned = /^(@spur\/(graphql|db|api)|@pothos\/|graphql$|drizzle-orm|postgres$|pg$)/;
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    for (const dep of deps) expect(banned.test(dep), `package.json lists ${dep}`).toBe(false);
    for (const [file, source] of Object.entries(sources)) {
      for (const specifier of importsOf(source)) {
        expect(banned.test(specifier), `${file} imports ${specifier}`).toBe(false);
      }
    }
    expect(Object.keys(sources)).toContain('../src/config/bundle-archive.ts');
  });
});
