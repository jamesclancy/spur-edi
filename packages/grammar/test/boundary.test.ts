import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { sources } from './load.ts';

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

// zod: the X12 definition importer validates its template (WP-114, ADR-011).
const ALLOWED = ['@spur/domain', 'ajv/dist/2020.js', 'yaml', 'zod'];

const IMPORT =
  /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

const importsOf = (source: string): string[] =>
  [...source.matchAll(IMPORT)].map((m) => m[1] ?? m[2] ?? '');

describe('package boundary', () => {
  it('REQ-CON-002 finds the package sources', () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(3);
  });

  it('REQ-CON-002 imports no Node I/O module', () => {
    for (const [file, source] of Object.entries(sources)) {
      for (const specifier of importsOf(source)) {
        const bare = specifier.replace(/^node:/, '');
        expect(IO_MODULES, `${file} imports ${specifier}`).not.toContain(bare);
        expect(
          specifier.startsWith('.') || ALLOWED.includes(specifier),
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it('REQ-CON-002 depends only on the allowed runtime packages (Q-007, ADR-011, WP-114)', () => {
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@spur/domain', 'ajv', 'yaml', 'zod']);
  });
});
