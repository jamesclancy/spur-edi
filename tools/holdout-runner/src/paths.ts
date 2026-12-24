import { existsSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { UsageError } from './errors.ts';

/** The checkout this runner lives in: the nearest folder above it with pnpm-workspace.yaml. */
export function checkoutRoot(from: string = fileURLToPath(import.meta.url)): string {
  let dir = dirname(from);
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const up = dirname(dir);
    if (up === dir) throw new UsageError('The runner is not inside a Spur checkout');
    dir = up;
  }
}

/**
 * The scenario root as a real path. Section 17: builders never see a scenario, so a root inside
 * the runner's own checkout (or a link into it) is refused (specs/holdout-format.md "Running").
 */
export function scenarioRoot(path: string, checkout: string = checkoutRoot()): string {
  let real: string;
  try {
    real = realpathSync(resolve(path));
  } catch {
    throw new UsageError('The scenario path does not exist');
  }
  if (isInside(realpathSync(checkout), real, true)) {
    throw new UsageError(
      'The scenario path is inside this repository; holdout scenarios live outside it',
    );
  }
  return real;
}

/** Whether `child` lies strictly inside `parent` (or is it, with `orSame`). Both absolute. */
export function isInside(parent: string, child: string, orSame = false): boolean {
  const back = relative(parent, child);
  if (back === '') return orSame;
  return !(back === '..' || back.startsWith(`..${sep}`) || isAbsolute(back));
}
