import { execFileSync } from 'node:child_process';

/** Paths under these prefixes are deliberate rule-breaking fixtures for repo-checks' own tests. */
export const FIXTURE_PREFIXES = [
  'tools/repo-checks/test/fixtures/',
  'tools/repo-checks/test/lint-fixtures/',
] as const;

export const isFixturePath = (path: string): boolean =>
  FIXTURE_PREFIXES.some((prefix) => path.startsWith(prefix));

export function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** Tracked and untracked-but-not-ignored files, relative to the repository root. */
export function listRepoFiles(root: string): string[] {
  return git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], root)
    .split('\0')
    .filter((p) => p !== '');
}
