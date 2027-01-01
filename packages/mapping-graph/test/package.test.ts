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

// WP-924 AC7: the layout block's Zod schema (deliverable 1) adds zod, which does no I/O.
describe('WP-830 AC6 WP-924 AC7 the package has no I/O and nothing from apps', () => {
  it('WP-830 AC6 WP-924 AC7 REQ-CON-002 src imports only its own modules, the TypeScript compiler and zod', () => {
    const external = files.flatMap((f) => importsOf(f).filter((i) => !i.startsWith('./')));
    expect([...new Set(external)].sort()).toEqual(['typescript', 'zod']);
  });

  it('WP-830 AC6 WP-924 AC7 the runtime dependencies are typescript (Q-970) and zod', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies)).toEqual(['typescript', 'zod']);
  });

  it('WP-830 Q-970 only the parser entry loads the TypeScript compiler', () => {
    const loads = (file: string, seen = new Set<string>()): string[] => {
      if (seen.has(file)) return [];
      seen.add(file);
      return importsOf(file).flatMap((i) => (i.startsWith('./') ? loads(i.slice(2), seen) : [i]));
    };
    expect(loads('index.ts')).toEqual(['zod']);
    expect(files.filter((f) => importsOf(f).includes('typescript'))).toEqual(['parse.ts']);
  });
});
