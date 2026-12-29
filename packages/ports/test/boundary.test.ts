import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { isQueueName, isRuntime } from '../src/index.ts';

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
const IMPORT =
  /(?:import|export)\s([^'"]*?)from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

describe('REQ-ARC-001 ports package boundary', () => {
  it('REQ-ARC-001 has no runtime dependency other than @spur/domain', () => {
    expect(Object.keys(pkg.dependencies)).toEqual(['@spur/domain']);
  });

  it('REQ-CON-002 imports only @spur/domain, relative files and the Readable type', () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(12);
    for (const [file, source] of Object.entries(sources)) {
      for (const m of source.matchAll(IMPORT)) {
        const clause = m[1] ?? '';
        const specifier = m[2] ?? m[3] ?? '';
        if (specifier === 'node:stream') {
          expect(clause.trim(), `${file}: node:stream must be a type-only import`).toBe(
            'type { Readable }',
          );
          continue;
        }
        expect(
          specifier.startsWith('./') || specifier === '@spur/domain',
          `${file} imports ${specifier}`,
        ).toBe(true);
      }
    }
  });
});

describe('REQ-ARC-002 type guards', () => {
  it('REQ-ARC-002 isRuntime accepts only aws, local and memory', () => {
    expect(['aws', 'local', 'memory'].every(isRuntime)).toBe(true);
    expect([undefined, 'AWS', 'prod', 1].some(isRuntime)).toBe(false);
  });
  it('REQ-ENG-009 CR-044 CR-092 isQueueName accepts only the job queues, large and webhook included', () => {
    const queues = ['ingest', 'process', 'flush', 'deliver', 'large', 'webhook'];
    expect(queues.every(isQueueName)).toBe(true);
    expect(['index', null, 2].some(isQueueName)).toBe(false);
  });
});
