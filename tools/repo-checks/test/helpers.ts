import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Absolute path of the tools/repo-checks package. */
export const packageRoot = resolve(here, '..');

/** Absolute path of the repository root. */
export const repoRoot = resolve(packageRoot, '../..');

export const fixture = (...parts: string[]): string => join(here, 'fixtures', ...parts);

export const readFixture = (...parts: string[]): string => readFileSync(fixture(...parts), 'utf8');

export const readJsonFixture = (...parts: string[]): unknown => JSON.parse(readFixture(...parts));

export const readRepoFile = (...parts: string[]): string =>
  readFileSync(join(repoRoot, ...parts), 'utf8');
