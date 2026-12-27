import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };

const src = fileURLToPath(new URL('../src/', import.meta.url));
const SPECIFIER = /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*['"]([^'"]+)['"]/g;
/** What the Lambda entries and the handlers they share may import. */
const LAMBDA = new Set([
  // The `aws` adapter set (WP-604b): the only package besides infra/ that imports the AWS SDK.
  '@spur/adapters-aws',
  '@spur/adapters-local',
  '@spur/channels',
  '@spur/domain',
  '@spur/engine',
  '@spur/ports',
  'zod',
]);
/**
 * The local process (WP-310) adds the local stack adapters, which reach AWS only through
 * @spur/adapters-aws, the snapshot compiler and database for `dev:lite` and the dev seed, the
 * in-process indexer and Node built-ins.
 */
const LOCAL = new Set([
  ...LAMBDA,
  '@spur/adapters-aws',
  '@spur/config-compiler',
  '@spur/db',
  '@spur/grammar',
  '@spur/grammar-packs',
  '@spur/script-runtime',
  '@spur/search',
]);
/**
 * The `migrate` entry (WP-606) adds the migration runner and the index template names, and its
 * `recompile-mappings` check (WP-721) the mapping compiler.
 */
const MIGRATE = new Set([...LAMBDA, '@spur/db', '@spur/script-runtime', '@spur/search']);
const MIGRATE_FILES = new Set(['lambda/migrate.ts', 'lambda/recompile-mappings.ts']);
const isLocal = (file: string) =>
  file === 'local.ts' || file.startsWith('local/') || file.startsWith('cli/');

const importsOf = (file: string): string[] =>
  [...readFileSync(`${src}${file}`, 'utf8').matchAll(SPECIFIER)]
    .map((m) => m[1] ?? '')
    .filter((s) => !s.startsWith('.') && !s.startsWith('node:'))
    // A package's subpath counts as the package (`@spur/grammar-packs/samples/...`).
    .map((s) => s.split('/').slice(0, 2).join('/'));

// The Biome rule covers `@aws-sdk/*` in all apps; this also covers `aws-lambda` and the rest.
it('AC6 apps/worker imports no AWS SDK package', () => {
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) =>
    f.endsWith('.ts'),
  );
  expect(files.length).toBeGreaterThanOrEqual(8);
  for (const file of files) {
    const allowed = isLocal(file) ? LOCAL : MIGRATE_FILES.has(file) ? MIGRATE : LAMBDA;
    expect(
      importsOf(file).filter((s) => !allowed.has(s)),
      file,
    ).toEqual([]);
  }
  expect(Object.keys(pkg.dependencies).filter((name) => !LOCAL.has(name))).toEqual([]);
});
