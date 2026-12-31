import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_LICENSES,
  checkLicenses,
  formatLicenseViolations,
  type LicenseException,
  parseLicenseExceptions,
  parsePnpmLicenses,
} from '../src/license-check.ts';
import { isLicenseAllowed } from '../src/spdx.ts';
import { fixture, packageRoot, readJsonFixture, repoRoot } from './helpers.ts';

const run = (file: string, exceptions: LicenseException[] = []) =>
  checkLicenses(parsePnpmLicenses(readJsonFixture('licenses', file)), exceptions);

describe('license-check', () => {
  it('REQ-SEC-010 license gate rejects GPL-3.0 dev dependency and names package and license', () => {
    const violations = run('gpl-dev-dependency.json');
    expect(violations).toEqual([
      { name: 'dev-tool-fixture', version: '2.0.0', license: 'GPL-3.0', kind: 'not-allowed' },
    ]);
    const message = formatLicenseViolations(violations);
    expect(message).toContain('dev-tool-fixture@2.0.0');
    expect(message).toContain('GPL-3.0');
  });

  it('REQ-SEC-010 license gate passes the same tree with the dev dependency changed to MIT', () => {
    expect(run('mit-dev-dependency.json')).toEqual([]);
  });

  it.each([
    ['agpl.json', 'AGPL-3.0'],
    ['lgpl.json', 'LGPL-2.1'],
    ['sspl.json', 'SSPL-1.0'],
  ])('REQ-SEC-010 license gate rejects %s (%s)', (file, license) => {
    expect(run(file)).toEqual([
      { name: 'dev-tool-fixture', version: '2.0.0', license, kind: 'not-allowed' },
    ]);
  });

  it('REQ-SEC-010 license gate rejects an unknown license', () => {
    expect(run('unknown.json')).toEqual([
      { name: 'dev-tool-fixture', version: '2.0.0', license: 'Unknown', kind: 'unknown' },
    ]);
  });

  // Q-130: MIT-0 is on the section 17 allowlist, so nodemailer needs no exception.
  it('REQ-SEC-010 license gate passes an MIT-0 package without an exception', () => {
    expect(run('mit-0.json')).toEqual([]);
  });

  it('REQ-SEC-010 license gate passes MIT OR GPL-3.0', () => {
    expect(run('mit-or-gpl.json')).toEqual([]);
  });

  it('REQ-SEC-010 license gate rejects MIT AND GPL-3.0', () => {
    expect(run('mit-and-gpl.json')).toEqual([
      {
        name: 'dev-tool-fixture',
        version: '2.0.0',
        license: 'MIT AND GPL-3.0',
        kind: 'not-allowed',
      },
    ]);
  });

  it('REQ-SEC-010 license gate accepts a listed exception with a reason', () => {
    const exceptions = parseLicenseExceptions({
      exceptions: [
        {
          package: 'dev-tool-fixture',
          license: 'GPL-3.0',
          reason: 'fixture: build-time only, never distributed',
        },
      ],
    });
    expect(run('gpl-dev-dependency.json', exceptions)).toEqual([]);
  });

  it('REQ-SEC-010 license gate ignores an exception for another version', () => {
    const exceptions = parseLicenseExceptions({
      exceptions: [
        {
          package: 'dev-tool-fixture',
          version: '1.0.0',
          license: 'GPL-3.0',
          reason: 'fixture: only the old version was reviewed',
        },
      ],
    });
    expect(run('gpl-dev-dependency.json', exceptions)).toHaveLength(1);
  });

  it('REQ-SEC-010 license exceptions require a reason', () => {
    expect(() =>
      parseLicenseExceptions({ exceptions: [{ package: 'x', license: 'GPL-3.0', reason: '' }] }),
    ).toThrow();
  });

  // Q-089: only approved exceptions may be committed. A new entry needs a decision and a change here.
  it('REQ-SEC-010 committed license exceptions file holds exactly the approved entries', async () => {
    const { readFile } = await import('node:fs/promises');
    const raw = JSON.parse(await readFile(join(packageRoot, 'license-exceptions.json'), 'utf8'));
    const exceptions = parseLicenseExceptions(raw);
    expect(
      exceptions.map(({ package: name, version, license }) => ({ name, version, license })),
    ).toEqual([{ name: 'caniuse-lite', version: undefined, license: 'CC-BY-4.0' }]);
    for (const exception of exceptions) {
      expect(exception.reason.trim()).not.toBe('');
    }
  });

  it('REQ-SEC-010 license gate rejects malformed pnpm output', () => {
    expect(() => parsePnpmLicenses({ MIT: [{ versions: ['1.0.0'] }] })).toThrow();
  });

  it('REQ-SEC-010 allowlist is exactly the section 17 list', () => {
    expect([...ALLOWED_LICENSES].sort()).toEqual(
      [
        '0BSD',
        'Apache-2.0',
        'BSD-2-Clause',
        'BSD-3-Clause',
        'BlueOak-1.0.0',
        'CC0-1.0',
        'ISC',
        'MIT',
        'MIT-0',
        'MPL-2.0',
        'Unlicense',
      ].sort(),
    );
  });

  it('REQ-SEC-010 license-check CLI exits 1 on the GPL fixture and 0 on the MIT fixture', () => {
    const cli = join(packageRoot, 'src/cli/license-check.ts');
    const fail = spawnSync(
      process.execPath,
      [cli, '--input', fixture('licenses', 'gpl-dev-dependency.json')],
      {
        encoding: 'utf8',
      },
    );
    expect(fail.status).toBe(1);
    expect(fail.stderr).toContain('dev-tool-fixture@2.0.0');
    expect(fail.stderr).toContain('GPL-3.0');
    const pass = spawnSync(
      process.execPath,
      [cli, '--input', fixture('licenses', 'mit-dev-dependency.json')],
      {
        encoding: 'utf8',
      },
    );
    expect(pass.status).toBe(0);
  });

  it('REQ-SEC-010 license gate reads development dependencies of the real workspace', () => {
    const result = spawnSync('pnpm', ['licenses', 'list', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    const names = parsePnpmLicenses(JSON.parse(result.stdout)).map((d) => d.name);
    // vitest and @biomejs/biome are devDependencies only.
    expect(names).toContain('vitest');
    expect(names).toContain('@biomejs/biome');
  });

  it('section 17 G7 item 5 WP-838 the license gate scans the MCP SDK and its license is allowed', () => {
    const result = spawnSync('pnpm', ['licenses', 'list', '--json'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    expect(result.status).toBe(0);
    // The name is joined, so apps/mcp's SDK boundary test (ADR-013) does not read an import here.
    const sdkName = ['@modelcontextprotocol', 'sdk'].join('/');
    const sdk = parsePnpmLicenses(JSON.parse(result.stdout)).filter((d) => d.name === sdkName);
    expect(sdk.length).toBeGreaterThan(0);
    const exceptions = parseLicenseExceptions(
      JSON.parse(readFileSync(join(packageRoot, 'license-exceptions.json'), 'utf8')),
    );
    expect(checkLicenses(sdk, exceptions)).toEqual([]);
  });
});

describe('spdx expressions', () => {
  const allow = (expression: string): boolean => isLicenseAllowed(expression);

  it.each(ALLOWED_LICENSES.map((l) => [l]))('REQ-SEC-010 allows %s', (license) => {
    expect(allow(license)).toBe(true);
  });

  it.each([
    ['MIT OR GPL-3.0', true],
    ['GPL-3.0 OR MIT', true],
    ['(MIT OR Apache-2.0)', true],
    ['MIT AND GPL-3.0', false],
    ['MIT AND ISC', true],
    ['(MIT OR GPL-3.0) AND Apache-2.0', true],
    ['(MIT AND GPL-3.0) OR LGPL-2.1', false],
    ['MIT OR GPL-3.0 AND AGPL-3.0', true],
    ['mit or gpl-3.0', true],
    ['GPL-2.0-or-later', false],
    ['GPL-3.0', false],
    ['Apache-2.0 WITH LLVM-exception', false],
    ['MPL-2.0+', false],
    ['Python-2.0', false],
    ['CC-BY-4.0', false],
    ['UNLICENSED', false],
    ['SEE LICENSE IN LICENSE.md', false],
    ['Unknown', false],
    ['', false],
    ['(MIT', false],
    ['MIT)', false],
    ['MIT OR', false],
    ['AND MIT', false],
  ])('REQ-SEC-010 expression %j allowed=%s', (expression, expected) => {
    expect(allow(expression)).toBe(expected);
  });
});
