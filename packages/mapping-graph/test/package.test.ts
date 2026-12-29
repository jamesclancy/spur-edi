import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const files = readdirSync(src).filter((f) => f.endsWith('.ts'));
const importsOf = (file: string): string[] =>
  [
    ...readFileSync(`${src}${file}`, 'utf8').matchAll(
      /^(?:import|export)\b[^;]*?from '([^']+)'/gms,
    ),
  ].map((m) => m[1] as string);

describe('WP-830 AC6 the package has no I/O and nothing from apps', () => {
  it('WP-830 AC6 REQ-CON-002 src imports only its own modules and the TypeScript compiler', () => {
    const external = files.flatMap((f) => importsOf(f).filter((i) => !i.startsWith('./')));
    expect([...new Set(external)]).toEqual(['typescript']);
  });

  it('WP-830 AC6 the only runtime dependency is typescript (Q-970)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies)).toEqual(['typescript']);
  });

  it('WP-830 Q-970 only the parser entry loads the TypeScript compiler', () => {
    const loads = (file: string, seen = new Set<string>()): string[] => {
      if (seen.has(file)) return [];
      seen.add(file);
      return importsOf(file).flatMap((i) => (i.startsWith('./') ? loads(i.slice(2), seen) : [i]));
    };
    expect(loads('index.ts')).toEqual([]);
    expect(files.filter((f) => importsOf(f).includes('typescript'))).toEqual(['parse.ts']);
  });
});
