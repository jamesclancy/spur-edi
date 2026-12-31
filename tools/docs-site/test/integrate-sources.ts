// WP-913: what the event webhooks and synchronous API pages are checked against, read from the
// source modules that WP-821 and WP-813 wrote and do not export. The source files are test inputs
// in tools/docs-site/turbo.json, so a change to them re-runs these tests. SPEC-Q-1190
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SYNC_SOURCE = 'apps/api/src/sync.ts';
export const DRY_RUN_SOURCE = 'packages/engine/src/dry-run/index.ts';
export const SAMPLE_SOURCE = 'packages/engine/src/dry-run/validate.ts';
export const PLACEHOLDER_SOURCE = 'apps/api/src/placeholder-secrets.ts';
export const WORKER_WEBHOOK_SOURCE = 'apps/worker/src/webhook.ts';
export const ROLE_SPEC = 'specs/sections/15-security-tenancy-and-access.md';

export const repoFile = (path: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');

/** Source text without comments, so a commented-out key is not read as a key. */
const withoutComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/** `export const NAME = 1024 * 1024;`: a product of numbers, underscores allowed. */
export function numericConstant(file: string, name: string, source = repoFile(file)): number {
  const match = new RegExp(`export const ${name} = ([0-9_* ]+);`).exec(source);
  if (match === null) throw new Error(`${file}: no numeric constant ${name}`);
  return (match[1] as string)
    .split('*')
    .map((part) => Number(part.trim().replace(/_/g, '')))
    .reduce((a, b) => a * b, 1);
}

/** `export const NAME = 'text';` */
export function stringConstant(file: string, name: string, source = repoFile(file)): string {
  const match = new RegExp(`export const ${name} = '([^']*)';`).exec(source);
  if (match === null) throw new Error(`${file}: no string constant ${name}`);
  return match[1] as string;
}

/** The text from the `{` at `open` to its matching `}`, both included. */
function braced(source: string, open: number, file: string): string {
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`${file}: unbalanced braces`);
}

/** The keys of an object literal's top level, shorthand included, spreads left out. */
export function topLevelKeys(objectText: string): string[] {
  let flat = '';
  let depth = 0;
  for (const char of objectText.slice(1, -1)) {
    if ('{[('.includes(char)) depth += 1;
    else if ('}])'.includes(char)) depth -= 1;
    else if (depth === 0) flat += char;
  }
  return flat
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '' && !part.startsWith('...'))
    .map((part) => (/^(\w+)/.exec(part) as RegExpExecArray)[1] as string);
}

/** The keys of `const NAME = z.object({ ... })`. */
export function zodObjectKeys(file: string, name: string, source = repoFile(file)): string[] {
  const text = withoutComments(source);
  const at = text.indexOf(`const ${name} = z.object(`);
  if (at < 0) throw new Error(`${file}: no z.object ${name}`);
  return topLevelKeys(braced(text, text.indexOf('{', at), file));
}

/** The member names of `export interface NAME { ... }`, in order. */
export function interfaceKeys(file: string, name: string, source = repoFile(file)): string[] {
  const text = withoutComments(source);
  const at = text.indexOf(`export interface ${name} {`);
  if (at < 0) throw new Error(`${file}: no interface ${name}`);
  const body = braced(text, text.indexOf('{', at), file);
  return [...body.slice(1, -1).matchAll(/^ {2}(\w+)\??:/gm)].map((m) => m[1] as string);
}

/**
 * The keys of the last `json(200, { ... })` answer in function `name` of the sync handler: the
 * answer a caller gets when the call ran.
 */
export function answerKeys(name: string, source = repoFile(SYNC_SOURCE)): string[] {
  const text = withoutComments(source);
  const at = text.indexOf(`async function ${name}(`);
  if (at < 0) throw new Error(`${SYNC_SOURCE}: no function ${name}`);
  // The function body opens with the first brace that ends a line; the return type's are inline.
  const body = braced(text, text.indexOf('{\n', at), SYNC_SOURCE);
  const answer = body.lastIndexOf('json(200, {');
  if (answer < 0) throw new Error(`${SYNC_SOURCE}: ${name} has no 200 answer`);
  return topLevelKeys(braced(body, body.indexOf('{', answer), SYNC_SOURCE));
}

/** A row of the role matrix in spec section 15: Admin, Developer, Operator, Viewer. */
export function roleRow(action: string, source = repoFile(ROLE_SPEC)): string[] {
  const line = source.split('\n').find((l) => l.startsWith(`| ${action} |`));
  if (line === undefined) throw new Error(`${ROLE_SPEC}: no row "${action}"`);
  return line
    .split('|')
    .slice(2, -1)
    .map((cell) => cell.trim());
}
