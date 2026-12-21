import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isFixturePath, listRepoFiles } from './git.ts';

export interface PackageJsonProblem {
  path: string;
  problem: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const show = (value: unknown): string => (value === undefined ? 'none' : JSON.stringify(value));

/**
 * Checks one package.json: `"license": "MIT"`, `"type": "module"` and
 * `"private": true`. A package with `publishConfig` is treated as published
 * and may omit `private`.
 */
export function checkPackageJson(path: string, json: unknown): PackageJsonProblem[] {
  if (!isRecord(json)) return [{ path, problem: 'package.json must be a JSON object' }];
  const problems: PackageJsonProblem[] = [];
  if (json.license !== 'MIT') {
    problems.push({ path, problem: `license must be "MIT" (found ${show(json.license)})` });
  }
  if (json.type !== 'module') {
    problems.push({ path, problem: `type must be "module" (found ${show(json.type)})` });
  }
  if (json.private !== true && json.publishConfig === undefined) {
    problems.push({
      path,
      problem: 'private must be true unless the package is published (has publishConfig)',
    });
  }
  return problems;
}

/** Every package.json in the repository, excluding node_modules and repo-checks fixtures. */
export function listPackageJsonPaths(root: string): string[] {
  return listRepoFiles(root)
    .filter((p) => p === 'package.json' || p.endsWith('/package.json'))
    .filter((p) => !p.split('/').includes('node_modules') && !isFixturePath(p))
    .filter((p) => existsSync(join(root, p)))
    .sort();
}

export function checkWorkspacePackageJsons(root: string): PackageJsonProblem[] {
  return listPackageJsonPaths(root).flatMap((path) => {
    let json: unknown;
    try {
      json = JSON.parse(readFileSync(join(root, path), 'utf8'));
    } catch {
      return [{ path, problem: 'package.json is not valid JSON' }];
    }
    return checkPackageJson(path, json);
  });
}
