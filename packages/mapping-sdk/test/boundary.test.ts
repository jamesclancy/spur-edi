import { describe, expect, it } from 'vitest';

// Reads package sources through Vite's import.meta.glob, so this package needs no Node I/O module.
declare global {
  interface ImportMeta {
    glob(
      pattern: string | string[],
      options: { query: '?raw'; import: 'default'; eager: true },
    ): Record<string, string>;
  }
}

const contract = import.meta.glob('../index.d.ts', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const sources = import.meta.glob(['../*.{ts,js}', '../test/**/*.ts', '!../test/boundary.test.ts'], {
  query: '?raw',
  import: 'default',
  eager: true,
});

const dts = (contract['../index.d.ts'] ?? '')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/\/\/.*$/gm, '');

const NODE_IO = [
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
  'process',
  'os',
];

describe('sandbox boundary', () => {
  it('REQ-SCR-004 AC7 index.d.ts exposes no fetch, timers, process, require, fs, env or Date', () => {
    expect(dts.length).toBeGreaterThan(0);
    for (const word of [
      'fetch',
      'setTimeout',
      'setInterval',
      'setImmediate',
      'clearTimeout',
      'clearInterval',
      'queueMicrotask',
      'process',
      'import',
      'readFile',
      'writeFile',
      'env',
      'Date',
      'WebAssembly',
      'globalThis',
      'Buffer',
    ]) {
      expect(dts, word).not.toMatch(new RegExp(`\\b${word}\\b`));
    }
    // `require` is an SDK method name (Doc.require, codes.require); no global of that name exists.
    expect(dts).not.toMatch(/\b(function|const|let|var|class|namespace)\s+require\b/);
    expect(dts).not.toMatch(/declare global/);
    expect(dts).not.toMatch(/reference\s+(types|path|lib)/);
  });

  it('REQ-CON-002 AC8 the package imports no Node I/O module', () => {
    const files = Object.keys(sources);
    expect(files).toContain('../index.js');
    expect(files).toContain('../index.d.ts');
    for (const [file, text] of Object.entries(sources)) {
      for (const mod of NODE_IO) {
        const spec = `['"](node:)?${mod}['"]`;
        expect(text, `${file} imports ${mod}`).not.toMatch(
          new RegExp(`(from\\s*${spec}|import\\s*\\(\\s*${spec}|require\\s*\\(\\s*${spec})`),
        );
      }
    }
  });
});
