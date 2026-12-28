import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

declare global {
  interface ImportMeta {
    glob(
      pattern: string | string[],
      options: { query: '?raw'; import: 'default'; eager: true },
    ): Record<string, string>;
  }
}

const sources = import.meta.glob('../src/**/*.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});

// WP-103 adds iconv-lite (charsets) and decimal.js (exact decimals), WP-107 saxes (streaming XML),
// all allowed by ADR-011. WP-705 adds fflate for xlsx zip packages: the one dependency Q-743
// allows (Q-938); ADR-011 already lists it for bundle archives.
const ALLOWED = [
  '@spur/domain',
  '@spur/grammar',
  'decimal.js',
  'fflate',
  'iconv-lite',
  'saxes',
  'zod',
];

const IMPORT =
  /(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

describe('package boundary (AC8)', () => {
  it('REQ-CON-002 imports only relative modules and the allowed packages', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(10);
    for (const [file, source] of Object.entries(sources)) {
      for (const m of source.matchAll(IMPORT)) {
        const specifier = m[1] ?? m[2] ?? '';
        expect(
          specifier.startsWith('.') || ALLOWED.includes(specifier),
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it('REQ-CON-002 depends only on domain, grammar, zod, decimal.js, fflate, iconv-lite and saxes at runtime', () => {
    expect(Object.keys(pkg.dependencies).sort()).toEqual(ALLOWED);
  });
});
