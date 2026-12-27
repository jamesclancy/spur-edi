// WP-718: `@spur/api` exports explicit subpaths instead of `./src/*`.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const SRC = join(import.meta.dirname, '..', 'src');

// Exactly the subpaths WP-718 lists (Q-932, decided: no `server`).
const SUBPATHS = [
  'wiring',
  'node-adapter',
  'local-adapters',
  'auth',
  'config',
  'mock-server',
  'persisted-documents',
];

describe('@spur/api package exports (WP-718)', () => {
  it('WP-718 AC4 the exports map lists exactly the explicit subpaths', () => {
    const manifest = JSON.parse(
      readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
    ) as { exports: Record<string, string> };
    expect(Object.keys(manifest.exports).sort()).toEqual(SUBPATHS.map((s) => `./${s}`).sort());
  });

  it.each(SUBPATHS)('WP-718 AC4 @spur/api/%s resolves to its module in src', (subpath) => {
    expect(require.resolve(`@spur/api/${subpath}`)).toBe(join(SRC, `${subpath}.ts`));
  });

  it.each(['src/anything-else.ts', 'src/wiring.ts', 'src/lambda.ts', 'lambda', 'server'])(
    'WP-718 AC4 @spur/api/%s fails to resolve',
    (subpath) => {
      expect(() => require.resolve(`@spur/api/${subpath}`)).toThrow(
        expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }),
      );
    },
  );
});
