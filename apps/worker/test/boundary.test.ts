import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

const src = fileURLToPath(new URL('../src/', import.meta.url));
const SPECIFIER = /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*['"]([^'"]+)['"]/g;
const ALLOWED = new Set([
  '@spur/adapters-local',
  '@spur/channels',
  '@spur/domain',
  '@spur/engine',
  '@spur/ports',
  'zod',
]);

// The Biome rule covers `@aws-sdk/*` in all apps; this also covers `aws-lambda` and the rest.
it('AC6 apps/worker imports no AWS SDK package', () => {
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
    f.endsWith('.ts'),
  );
  expect(files.length).toBeGreaterThanOrEqual(8);
  for (const file of files) {
    const imports = [...readFileSync(`${src}${file}`, 'utf8').matchAll(SPECIFIER)].map((m) => m[1]);
    const foreign = imports.filter((s) => s && !s.startsWith('.') && !ALLOWED.has(s));
    expect(foreign, file).toEqual([]);
  }
  expect(Object.keys(pkg.dependencies).filter((name) => !ALLOWED.has(name))).toEqual([]);
});
