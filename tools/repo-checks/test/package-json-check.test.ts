import { describe, expect, it } from 'vitest';
import {
  checkPackageJson,
  checkWorkspacePackageJsons,
  listPackageJsonPaths,
} from '../src/package-json-check.ts';
import { readJsonFixture, readRepoFile, repoRoot } from './helpers.ts';

const check = (name: string) =>
  checkPackageJson(
    `fixtures/${name}/package.json`,
    readJsonFixture('package-json', name, 'package.json'),
  );

describe('package-json-check', () => {
  it('REQ-CON-009 package-json-check fails a package.json without "license": "MIT" and names the path', () => {
    const problems = check('missing-license');
    expect(problems).toEqual([
      {
        path: 'fixtures/missing-license/package.json',
        problem: 'license must be "MIT" (found none)',
      },
    ]);
  });

  it('REQ-CON-009 package-json-check fails a non-MIT license', () => {
    expect(check('gpl-license')).toEqual([
      {
        path: 'fixtures/gpl-license/package.json',
        problem: 'license must be "MIT" (found "GPL-3.0")',
      },
    ]);
  });

  it('REQ-CON-001 package-json-check fails a package that is not an ES module', () => {
    expect(check('not-module')).toEqual([
      {
        path: 'fixtures/not-module/package.json',
        problem: 'type must be "module" (found "commonjs")',
      },
    ]);
  });

  it('REQ-CON-009 package-json-check fails an unpublished package without "private": true', () => {
    expect(check('not-private')).toEqual([
      {
        path: 'fixtures/not-private/package.json',
        problem: 'private must be true unless the package is published (has publishConfig)',
      },
    ]);
  });

  it('REQ-CON-009 package-json-check allows a published package without "private": true', () => {
    expect(check('published')).toEqual([]);
  });

  it('REQ-CON-009 package-json-check passes a valid package.json', () => {
    expect(check('valid')).toEqual([]);
  });

  it('REQ-CON-009 package-json-check rejects a package.json that is not an object', () => {
    expect(checkPackageJson('x/package.json', ['not', 'an', 'object'])).toEqual([
      { path: 'x/package.json', problem: 'package.json must be a JSON object' },
    ]);
  });

  it('REQ-CON-009 package-json-check passes on the real workspace', () => {
    expect(checkWorkspacePackageJsons(repoRoot)).toEqual([]);
  });

  it('REQ-CON-009 every package.json in the repo carries "license": "MIT"', () => {
    const paths = listPackageJsonPaths(repoRoot);
    expect(paths).toContain('package.json');
    expect(paths).toContain('packages/tsconfig/package.json');
    expect(paths).toContain('packages/biome/package.json');
    expect(paths).toContain('tools/repo-checks/package.json');
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false);
    for (const path of paths) {
      expect(JSON.parse(readRepoFile(path)).license, path).toBe('MIT');
    }
  });

  it('REQ-CON-009 the root LICENSE file is the MIT license text', () => {
    const license = readRepoFile('LICENSE');
    expect(license.startsWith('MIT License')).toBe(true);
    expect(license).toContain(
      'Permission is hereby granted, free of charge, to any person obtaining a copy',
    );
    expect(license).toContain('THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND');
  });
});
