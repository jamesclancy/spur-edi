import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const srcDir = join(import.meta.dirname, '..', 'src');
const files = readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
  .filter((f) => f.endsWith('.ts'))
  .map((f) => ({ file: f, text: readFileSync(join(srcDir, f), 'utf8') }));

describe('packages/channels/src boundaries', () => {
  it('REQ-ARC-001 imports no AWS SDK', () => {
    expect(files.length).toBeGreaterThan(5);
    for (const { file, text } of files) {
      expect(text, file).not.toMatch(/from\s+['"]@aws-sdk\//);
      expect(text, file).not.toMatch(/import\(\s*['"]@aws-sdk\//);
      expect(text, file).not.toMatch(/require\(\s*['"]@aws-sdk\//);
    }
  });

  it('REQ-CON-006 never reads the wall clock with Date.now() or new Date()', () => {
    for (const { file, text } of files) {
      expect(text, file).not.toMatch(/Date\.now\s*\(/);
      expect(text, file).not.toMatch(/new Date\(\s*\)/);
    }
  });
});

const repoRoot = join(import.meta.dirname, '..', '..', '..');
const AWS_SDK_IMPORT = /(?:from\s+|import\(\s*|require\(\s*)['"]@aws-sdk\//;
// Lint fixtures hold deliberate violations that prove the biome rule fires. `.open-next` is the
// console's generated OpenNext build (WP-603), which bundles OpenNext's own AWS SDK clients.
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.turbo',
  '.open-next',
  'fixtures',
  'lint-fixtures',
]);

function sourceFiles(dir: string): string[] {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    if (e.isDirectory()) return SKIP_DIRS.has(e.name) ? [] : sourceFiles(join(dir, e.name));
    return /\.(?:ts|tsx|js|mjs)$/.test(e.name) ? [join(dir, e.name)] : [];
  });
}

describe('workspace AWS SDK boundary (WP-402 AC8)', () => {
  it('REQ-ARC-001 no AWS SDK import or dependency outside packages/adapters-aws and infra', () => {
    const workspaces = ['packages', 'apps', 'tools'].flatMap((group) =>
      readdirSync(join(repoRoot, group), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => `${group}/${e.name}`),
    );
    const checked = workspaces.filter((w) => w !== 'packages/adapters-aws');
    expect(checked).toContain('packages/channels');
    for (const workspace of checked) {
      for (const file of sourceFiles(join(repoRoot, workspace))) {
        expect(readFileSync(file, 'utf8'), file).not.toMatch(AWS_SDK_IMPORT);
      }
      let manifest = '';
      try {
        manifest = readFileSync(join(repoRoot, workspace, 'package.json'), 'utf8');
      } catch {
        continue;
      }
      expect(manifest, `${workspace}/package.json`).not.toMatch(/"@aws-sdk\//);
    }
  });
});
