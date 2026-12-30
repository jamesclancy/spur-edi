import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// WP-816 AC1 (ADR-013 conditions 1 and 3): the SDK is pinned exactly and only apps/mcp depends on
// or imports it. The licence gate (`pnpm license:check`) and osv-scanner run over the whole
// lockfile in CI (section 17 gates 5 and 6); the PR records their result for the SDK's tree.

const SDK = '@modelcontextprotocol/sdk';
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const files = execFileSync(
  'git',
  ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
  {
    cwd: ROOT,
    encoding: 'utf8',
  },
)
  .split('\0')
  .filter((p) => p !== '' && !p.split('/').includes('node_modules'));
const text = (path: string) => readFileSync(join(ROOT, path), 'utf8');

describe('WP-816 ADR-013 SDK boundary', () => {
  it('ADR-013 AC1 the SDK is pinned to an exact version in the catalog', () => {
    const pin = /^\s+"@modelcontextprotocol\/sdk": (\S+)$/m.exec(text('pnpm-workspace.yaml'))?.[1];
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    // The package's own metadata, as installed (its exports map has no ./package.json).
    const installed = JSON.parse(text(`apps/mcp/node_modules/${SDK}/package.json`)) as {
      version: string;
      license: string;
    };
    expect(installed.version).toBe(pin);
    expect(installed.license).toBe('MIT');
  });

  it('ADR-013 AC1 no package other than apps/mcp depends on the SDK', () => {
    const dependents = files
      .filter((p) => p.endsWith('package.json'))
      .filter((p) => {
        const json = JSON.parse(text(p)) as Record<string, Record<string, string> | undefined>;
        return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(
          (k) => json[k]?.[SDK] !== undefined,
        );
      });
    expect(dependents).toEqual(['apps/mcp/package.json']);
  });

  it('ADR-013 AC1 no source outside apps/mcp imports the SDK', () => {
    const importers = files
      .filter((p) => /\.(?:[cm]?[jt]sx?)$/.test(p) && !p.startsWith('apps/mcp/'))
      .filter((p) => text(p).includes(`'${SDK}`) || text(p).includes(`"${SDK}`));
    expect(importers).toEqual([]);
  });
});

describe('WP-819 AC9 ADR-013 condition 4 no web framework', () => {
  const HONO = ['hono', '@hono/node-server'];
  const imports = (source: string, name: string) =>
    new RegExp(
      `from\\s+['"]${name.replace('/', '\\/')}(?:/[^'"]*)?['"]|import\\(\\s*['"]${name}`,
    ).test(source);

  it('WP-819 AC9 no source in the repository, apps/mcp included, imports hono or @hono/node-server', () => {
    const importers = files
      .filter((p) => /\.(?:[cm]?[jt]sx?)$/.test(p))
      .filter((p) => HONO.some((name) => imports(text(p), name)));
    expect(importers).toEqual([]);
  });

  it('WP-819 AC9 no package depends on them directly; they come only with the SDK, MIT licensed', () => {
    const direct = files
      .filter((p) => p.endsWith('package.json'))
      .filter((p) => {
        const json = JSON.parse(text(p)) as Record<string, Record<string, string> | undefined>;
        return ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].some(
          (k) => HONO.some((name) => json[k]?.[name] !== undefined),
        );
      });
    expect(direct).toEqual([]);
    const sdk = JSON.parse(text(`apps/mcp/node_modules/${SDK}/package.json`)) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(sdk.dependencies)).toEqual(expect.arrayContaining(HONO));
  });
});
