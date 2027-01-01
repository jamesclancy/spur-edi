// WP-919: the command-line steps of the UN/EDIFACT walkthrough (docs/guide/grammars/edifact.md), run
// as the page prints them over the importer's invented test directory (ZZTEST, Q-1095): the page's
// command lines are read from its code blocks, the reader's folders swapped for temporary ones, and
// each command's output is compared with the output the page prints. No UNECE file is read.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Token, Tokens } from 'marked';
// The importer's own fixture writer: invented content in the D.96A file layout, packed as the
// release ships (Q-1095). Only the test reads it; nothing of it reaches the page.
import { fixtureSourceBytes } from '../../edifact-importer/test/helpers.ts';
import { codeBlocks, section } from './guide-sources.ts';

export const REPO = fileURLToPath(new URL('../../../', import.meta.url));
export const GRAMMARS_DIR = join(REPO, 'docs/guide/grammars');
export const readPage = (name: string) => readFileSync(join(GRAMMARS_DIR, name), 'utf8');

/** The reader's folders as the page writes them, and where the page's output shows them. */
export const PAGE_DOWNLOAD = '~/unece/d96a';
export const PAGE_PACKS = '~/spur-packs';
export const PAGE_PACKS_ABSOLUTE = '/home/you/spur-packs';

/** The folders one run of the walkthrough uses in place of the reader's. */
export interface WalkthroughDirs {
  root: string;
  download: string;
  packs: string;
}

/** Writes the invented test directory, as a release download, into `root/download`. */
export function writeInventedDownload(root: string): WalkthroughDirs {
  const download = join(root, 'download');
  const packs = join(root, 'packs');
  mkdirSync(download, { recursive: true });
  mkdirSync(packs, { recursive: true });
  for (const [name, bytes] of fixtureSourceBytes()) writeFileSync(join(download, name), bytes);
  return { root, download, packs };
}

/** The code blocks of a section with this info string. */
export function blocks(markdown: string, heading: string, lang: string): string[] {
  return codeBlocks(section(markdown, heading))
    .filter((b) => b.lang === lang)
    .map((b) => b.text);
}

/** The one line of the section's `sh` blocks that starts with `prefix`. */
export function commandLine(markdown: string, heading: string, prefix: string): string {
  const lines = blocks(markdown, heading, 'sh')
    .flatMap((b) => b.split('\n'))
    .filter((l) => l.startsWith(prefix));
  if (lines.length !== 1) throw new Error(`"${heading}": ${lines.length} lines start "${prefix}"`);
  return lines[0] as string;
}

/** The reader's folders in a command or an output replaced with the run's own. */
export function localise(text: string, dirs: WalkthroughDirs): string {
  return text
    .replaceAll(PAGE_DOWNLOAD, dirs.download)
    .replaceAll(PAGE_PACKS_ABSOLUTE, dirs.packs)
    .replaceAll(PAGE_PACKS, dirs.packs);
}

export interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
}

function node(args: string[], cwd: string, env: Record<string, string> = {}): Ran {
  const run = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/** `NAME=value` settings in front of a command line, and the rest of its words. */
function splitCommand(line: string): { env: Record<string, string>; words: string[] } {
  const env: Record<string, string> = {};
  const words = line.split(/\s+/);
  while (words[0] !== undefined && /^[A-Z_]+=/.test(words[0])) {
    const [name, value] = (words.shift() as string).split('=') as [string, string];
    env[name] = value;
  }
  return { env, words };
}

/**
 * The page's `pnpm --filter @spur/edifact-importer run import -- ...` line, run as the script that
 * pnpm runs (`node src/cli/import.ts`) without the build pnpm does first; turbo has built it.
 */
export function runImport(line: string, dirs: WalkthroughDirs): Ran {
  const { words } = splitCommand(localise(line, dirs));
  const at = words.indexOf('--');
  if (words.slice(0, 5).join(' ') !== 'pnpm --filter @spur/edifact-importer run import' || at < 0) {
    throw new Error(`not the importer's import script: ${line}`);
  }
  return node(
    [join(REPO, 'tools/edifact-importer/src/cli/import.ts'), ...words.slice(at + 1)],
    REPO,
  );
}

/** A `node <repo file> ...` line of the page, run from the repository root with its settings. */
export function runNodeLine(line: string, dirs: WalkthroughDirs, cwd = REPO): Ran {
  const { env, words } = splitCommand(localise(line, dirs));
  if (words[0] !== 'node' || words[1] === undefined) throw new Error(`not a node line: ${line}`);
  return node([join(REPO, words[1]), ...words.slice(2)], cwd, env);
}

/** The Field and Value rows of the section's first table, backticks removed. */
export function fieldTable(tokens: readonly Token[]): Map<string, string> {
  const table = tokens.find((t): t is Tokens.Table => t.type === 'table');
  if (table === undefined) throw new Error('no table in the section');
  const cell = (c: Tokens.TableCell | undefined) => (c?.text ?? '').replace(/`/g, '').trim();
  return new Map(table.rows.map((row) => [cell(row[0]), cell(row[1])]));
}
