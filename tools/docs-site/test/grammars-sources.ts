// WP-919: what the getting-grammars pages are checked against, read from the modules that hold the
// names (the importer CLI, the New grammar dialog and its EDIFACT and code list steps, the X12
// import command), which do not export them. The source files are test inputs in
// tools/docs-site/turbo.json, so a change to them re-runs these tests.
import { repoFile } from './integrate-sources.ts';

export const IMPORT_CLI_SOURCE = 'tools/edifact-importer/src/cli/import.ts';
export const FETCH_CLI_SOURCE = 'tools/edifact-importer/src/cli/fetch-import.ts';
export const IMPORTER_PACKAGE = 'tools/edifact-importer/package.json';
export const NEW_GRAMMAR_SOURCE = 'apps/web/src/components/grammars/new-grammar.tsx';
export const EDIFACT_FIELDS_SOURCE = 'apps/web/src/components/grammars/edifact-import.tsx';
export const EDIFACT_LIB_SOURCE = 'apps/web/src/lib/grammars/edifact-import.ts';
export const SAVE_LISTS_SOURCE = 'apps/web/src/components/grammars/save-code-lists.tsx';
export const GRAMMAR_LIST_SOURCE = 'apps/web/src/components/grammars/grammar-list.tsx';
export const X12_CLI_SOURCE = 'apps/cli/src/grammar/command.ts';

/** A template literal without interpolation, assigned to `const NAME = \`...\`;`. */
export function plainTemplate(file: string, name: string, source = repoFile(file)): string {
  const match = new RegExp(`const ${name} = \`([^\`]*)\`;`).exec(source);
  if (match === null) throw new Error(`${file}: no template literal ${name}`);
  const text = match[1] as string;
  if (text.includes('${') || text.includes('\\')) throw new Error(`${file}: ${name} is not plain`);
  return text;
}

/** The `--name` options a usage text lists. */
export const usageOptions = (usage: string): string[] =>
  [...usage.matchAll(/^ {2}(--[a-z-]+)/gm)].map((m) => m[1] as string);

/** The `{ id: '...', label: '...' }` labels of a `const NAME = [...]` list, in order. */
export function listLabels(file: string, name: string, source = repoFile(file)): string[] {
  const at = source.indexOf(`const ${name}`);
  if (at < 0) throw new Error(`${file}: no list ${name}`);
  const body = source.slice(at, source.indexOf('];', at));
  return [...body.matchAll(/label: '([^']*)'/g)].map((m) => m[1] as string);
}

/** The values of a `const NAME: Record<...> = { key: 'text', ... }` table, by key. */
export function textTable(
  file: string,
  name: string,
  source = repoFile(file),
): Map<string, string> {
  const at = source.indexOf(`const ${name}`);
  if (at < 0) throw new Error(`${file}: no table ${name}`);
  const body = source.slice(at, source.indexOf('};', at));
  return new Map(
    [...body.matchAll(/^\s+'?([\w-]+)'?: '([^']*)',$/gm)].map((m) => [
      m[1] as string,
      m[2] as string,
    ]),
  );
}

/** True when the source holds this text as JSX text or a string literal. */
export function holdsText(file: string, text: string, source = repoFile(file)): boolean {
  const flat = source.replace(/\s+/g, ' ');
  return flat.includes(`>${text}<`) || flat.includes(`> ${text} <`) || flat.includes(`'${text}'`);
}

/** The capability of the `<RoleGate>` that wraps `<component ...>` in a source file. */
export function gateOf(file: string, component: string, source = repoFile(file)): string {
  const at = source.indexOf(`<${component} `);
  if (at < 0) throw new Error(`${file}: no <${component}>`);
  const gates = [...source.slice(0, at).matchAll(/<RoleGate capability="(\w+)">/g)];
  const last = gates.at(-1);
  if (last === undefined) throw new Error(`${file}: <${component}> has no RoleGate`);
  return last[1] as string;
}
