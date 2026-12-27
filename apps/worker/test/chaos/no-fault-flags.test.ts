import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHAOS_CHILD_VARIABLE } from './plan.ts';

// WP-608b AC6 (Q-705): the chaos suite uses test adapters and process control only. No product
// source under apps/*/src or packages/*/src reads a fault or chaos switch, and the suite's own
// variable is read by its test worker only. The AWS calls of the staging levers are reachable only
// through the `@spur/adapters-aws/chaos` subpath, which no product or infra source imports.

const ROOT = new URL('../../../../', import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === 'node_modules' || name === 'dist') return [];
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(ts|tsx|mts)$/.test(name) ? [path] : [];
  });
}

const productSources = (): string[] =>
  ['apps', 'packages', 'infra'].flatMap((group) =>
    readdirSync(join(ROOT, group)).flatMap((pkg) => {
      const src = join(ROOT, group, pkg, 'src');
      try {
        return statSync(src).isDirectory() ? sources(src) : [];
      } catch {
        return [];
      }
    }),
  );

describe('no fault flags in product code (WP-608b AC6, Q-705)', () => {
  it('AC6 Q-705 no product source names a fault or chaos switch, or the chaos worker variable', () => {
    const files = productSources();
    expect(files.length).toBeGreaterThan(100);
    const flagged = files.filter((file) => {
      const text = readFileSync(file, 'utf8');
      return (
        /SPUR_[A-Z0-9_]*(FAULT|CHAOS)/.test(text) ||
        /\b(faultInjection|injectFault|chaosMode|faultMode)\b/.test(text) ||
        text.includes(CHAOS_CHILD_VARIABLE)
      );
    });
    expect(flagged.map((f) => relative(ROOT, f))).toEqual([]);
  });

  it("AC6 Q-705 no product or infra source imports the staging levers' AWS calls", () => {
    const lever = join('packages', 'adapters-aws', 'src', 'chaos-levers.ts');
    const importers = productSources().filter((file) => {
      if (relative(ROOT, file) === lever) return false;
      const text = readFileSync(file, 'utf8');
      return /adapters-aws\/chaos|chaos-levers|\bcreateChaosAws\b|\bChaosAws\b/.test(text);
    });
    expect(importers.map((f) => relative(ROOT, f))).toEqual([]);
  });

  it('AC6 Q-705 the chaos worker variable is read by the suite worker only', () => {
    const readers = sources(new URL('./', import.meta.url).pathname).filter((file) =>
      /process\.env\[CHAOS_CHILD_VARIABLE\]/.test(readFileSync(file, 'utf8')),
    );
    expect(readers.map((f) => relative(ROOT, f))).toEqual([
      'apps/worker/test/chaos/worker-child.ts',
    ]);
  });
});
