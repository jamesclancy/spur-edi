import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { packageRoot, repoRoot } from './helpers.ts';

interface Diagnostic {
  category: string;
  file: string;
}

const require = createRequire(import.meta.url);
const biomeBin = join(require.resolve('@biomejs/biome/package.json'), '..', 'bin', 'biome');

/**
 * Runs Biome with the repository's lint configuration on a copy of
 * test/lint-fixtures, so each fixture sits at its pretend package path
 * (packages/domain/..., infra/...) relative to the config, exactly as a real
 * file would under the repository root.
 */
function lintFixtures(): Diagnostic[] {
  const dir = mkdtempSync(join(tmpdir(), 'spur-lint-'));
  try {
    cpSync(join(packageRoot, 'test/lint-fixtures'), dir, { recursive: true });
    const root = JSON.parse(readFileSync(join(repoRoot, 'biome.json'), 'utf8')) as {
      extends: string[];
    };
    // Same config as `pnpm lint`, minus the root-only file excludes and VCS settings.
    const config = {
      extends: root.extends.map((entry) => fileURLToPath(import.meta.resolve(entry))),
    };
    writeFileSync(join(dir, 'biome.json'), JSON.stringify(config));
    const result = spawnSync(biomeBin, ['lint', '--reporter=json', '--max-diagnostics=none', '.'], {
      cwd: dir,
      encoding: 'utf8',
    });
    const report = JSON.parse(result.stdout) as {
      diagnostics: { category: string; location: { path: string } }[];
    };
    return report.diagnostics.map((d) => ({ category: d.category, file: d.location.path }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

let diagnostics: Diagnostic[] = [];
const categoriesFor = (file: string): string[] =>
  diagnostics.filter((d) => d.file === file).map((d) => d.category);

beforeAll(() => {
  diagnostics = lintFixtures();
});

afterAll(() => {
  diagnostics = [];
});

describe('Biome boundary rule', () => {
  it('REQ-CON-002 node:fs import under packages/domain fails lint', () => {
    expect(categoriesFor('packages/domain/src/imports-node-fs.ts')).toEqual([
      'lint/style/noRestrictedImports',
    ]);
  });

  it('REQ-CON-002 node:fs import under packages/adapters-local passes lint', () => {
    expect(categoriesFor('packages/adapters-local/src/imports-node-fs.ts')).toEqual([]);
  });

  it.each([
    'packages/edi-core/src/imports-node-net.ts',
    'packages/grammar/src/imports-bare-fs.ts',
    'packages/mapping-sdk/src/imports-child-process.ts',
  ])('REQ-CON-002 Node I/O import fails lint in %s', (file) => {
    expect(categoriesFor(file)).toContain('lint/style/noRestrictedImports');
  });

  it('REQ-CON-002 non-I/O Node module (node:crypto) under packages/domain passes lint', () => {
    expect(categoriesFor('packages/domain/src/imports-node-crypto.ts')).toEqual([]);
  });
});

describe('Biome AWS SDK rule', () => {
  it.each([
    'apps/api/src/imports-aws-sdk.ts',
    'packages/engine/src/imports-aws-sdk.ts',
    'packages/domain/src/imports-aws-sdk.ts',
  ])(
    'REQ-CON-002 @aws-sdk/client-s3 import outside adapters-aws and infra fails lint: %s',
    (file) => {
      expect(categoriesFor(file)).toEqual(['lint/style/noRestrictedImports']);
    },
  );

  it.each(['packages/adapters-aws/src/imports-aws-sdk.ts', 'infra/cdk/src/imports-aws-sdk.ts'])(
    'REQ-CON-002 @aws-sdk/client-s3 import passes lint in %s',
    (file) => {
      expect(categoriesFor(file)).toEqual([]);
    },
  );
});

describe('Biome clock rule', () => {
  it('REQ-CON-006 Date.now() outside packages/adapters-* fails lint', () => {
    expect(categoriesFor('packages/engine/src/date-now.ts')).toEqual(['plugin']);
  });

  it('REQ-CON-006 new Date() with no arguments outside adapters fails lint', () => {
    expect(categoriesFor('packages/domain/src/new-date.ts')).toEqual(['plugin']);
  });

  it('REQ-CON-006 a Date.now reference outside adapters fails lint', () => {
    expect(categoriesFor('packages/domain/src/date-now-reference.ts')).toEqual(['plugin']);
  });

  it('REQ-CON-006 new Date(value) with an argument passes lint', () => {
    expect(categoriesFor('packages/domain/src/new-date-with-argument.ts')).toEqual([]);
  });

  it('REQ-CON-006 Date.now() and new Date() inside packages/adapters-local pass lint', () => {
    expect(categoriesFor('packages/adapters-local/src/date-now.ts')).toEqual([]);
  });

  it('REQ-CON-006 Date.now() in a test file passes lint', () => {
    expect(categoriesFor('packages/engine/src/clock.test.ts')).toEqual([]);
  });
});

describe('Biome explicit any rule', () => {
  it('REQ-CON-001 an unexplained any fails lint', () => {
    expect(categoriesFor('packages/engine/src/explicit-any.ts')).toEqual([
      'lint/suspicious/noExplicitAny',
    ]);
  });

  it('REQ-CON-001 an any with a suppression comment that gives a reason passes lint', () => {
    expect(categoriesFor('packages/engine/src/explicit-any-with-reason.ts')).toEqual([]);
  });

  it('REQ-CON-001 a suppression comment without a reason fails lint', () => {
    expect(categoriesFor('packages/engine/src/explicit-any-without-reason.ts')).toContain(
      'suppressions/parse',
    );
  });
});

describe('Biome fixtures', () => {
  it('REQ-CON-002 fixture lint run reports no diagnostics outside the expected files', () => {
    const expected = new Set([
      'packages/domain/src/imports-node-fs.ts',
      'packages/edi-core/src/imports-node-net.ts',
      'packages/grammar/src/imports-bare-fs.ts',
      'packages/mapping-sdk/src/imports-child-process.ts',
      'apps/api/src/imports-aws-sdk.ts',
      'packages/engine/src/imports-aws-sdk.ts',
      'packages/domain/src/imports-aws-sdk.ts',
      'packages/engine/src/date-now.ts',
      'packages/domain/src/new-date.ts',
      'packages/domain/src/date-now-reference.ts',
      'packages/engine/src/explicit-any.ts',
      'packages/engine/src/explicit-any-without-reason.ts',
    ]);
    expect(diagnostics.filter((d) => !expected.has(d.file))).toEqual([]);
  });
});
