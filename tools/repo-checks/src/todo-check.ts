import { existsSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { isFixturePath, listRepoFiles } from './git.ts';

export interface MarkerFinding {
  path: string;
  line: number;
  text: string;
}

// The marker words are assembled from parts so this file does not flag itself.
const MARKERS = ['TO' + 'DO', 'FIX' + 'ME'];
const MARKER = new RegExp(`\\b(?:${MARKERS.join('|')})\\b`);
const ID = /\b(?:WP|Q)-\d{3}\b/;

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.grit',
  '.graphql',
  '.sql',
  '.sh',
  '.yml',
  '.yaml',
  '.toml',
]);

const GENERATED = new Set(['pnpm-lock.yaml']);

/** Section 17 gate 9 applies to source files; docs and generated files are skipped. */
export function isCheckedSourceFile(path: string): boolean {
  if (isFixturePath(path) || GENERATED.has(path)) return false;
  return SOURCE_EXTENSIONS.has(extname(path));
}

/** Markers that do not name a work package (WP-123) or question (Q-123) later on the same line. */
export function findUnlinkedMarkers(path: string, content: string): MarkerFinding[] {
  const findings: MarkerFinding[] = [];
  content.split(/\r?\n/).forEach((text, index) => {
    const match = MARKER.exec(text);
    if (match && !ID.test(text.slice(match.index))) {
      findings.push({ path, line: index + 1, text: text.trim() });
    }
  });
  return findings;
}

export function checkWorkspaceTodos(root: string): MarkerFinding[] {
  return listRepoFiles(root)
    .filter(isCheckedSourceFile)
    .filter((p) => existsSync(join(root, p)))
    .flatMap((p) => findUnlinkedMarkers(p, readFileSync(join(root, p), 'utf8')));
}
