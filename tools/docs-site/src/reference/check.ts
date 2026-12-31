// Compares generated reference pages with the files under the guide, and writes them (WP-903).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { listGuidePages } from '../site.ts';
import { REFERENCE_DIR, REGENERATE_COMMAND } from './generate.ts';

const FIX = `run \`${REGENERATE_COMMAND}\` and commit the result`;

/** Pages under `reference/` on disk, as guide-relative paths. */
function referencePagesOnDisk(guideDir: string): string[] {
  if (!existsSync(join(guideDir, REFERENCE_DIR))) return [];
  return listGuidePages(guideDir).filter((path) => path.startsWith(`${REFERENCE_DIR}/`));
}

/**
 * One problem per page that differs, is missing or is no longer generated, each naming the file
 * and the command that fixes it. Empty when the committed pages are current.
 */
export function checkReference(guideDir: string, files: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [path, text] of files) {
    const file = join(guideDir, path);
    if (!existsSync(file)) problems.push(`${path} is missing: ${FIX}`);
    else if (readFileSync(file, 'utf8') !== text) problems.push(`${path} is out of date: ${FIX}`);
  }
  for (const path of referencePagesOnDisk(guideDir)) {
    if (!files.has(path)) problems.push(`${path} is not generated any more: ${FIX}`);
  }
  return problems;
}

/** Writes the pages and removes any page under `reference/` the generator no longer makes. */
export function writeReference(guideDir: string, files: ReadonlyMap<string, string>): void {
  for (const path of referencePagesOnDisk(guideDir)) {
    if (!files.has(path)) rmSync(join(guideDir, path));
  }
  for (const [path, text] of files) {
    const file = join(guideDir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
}
